// @vitest-environment jsdom
/**
 * The Share dialog opens ABOVE the window that opened it (card 5ff1b997: Skill
 * pop-up -> Share drew the dialog under the pop-up, dimmed and unusable). Design
 * SK-S2 replaced that pop-up with the Skill's own page, so no window host is left;
 * the layer rule still holds for every window in the estate.
 *
 * Root cause: the Share backdrop sat at calc(var(--z-modal) + 50) = 450 while the
 * windows it is opened from carry their own, higher layers (.modal-overlay is 1000,
 * and 10000 on a phone); both portal to <body>, so 450 always lost. The class fixed
 * here is the one the Request a change panel was fixed for: a sheet or dialog opened
 * from inside a window sits on the sheet layer token, above every window overlay.
 * The step-up confirmation stays inside Share's own box, so it draws above Share
 * through Share's stacking context and is not portalled.
 *
 * Three kinds of proof, because jsdom draws no stylesheets:
 *   1. the LAYER census resolves every z-index from the stylesheets;
 *   2. the HOST census lists every host of ShareButton / ShareDialog by what draws
 *      behind it (page, page tab, inline detail or window), so a new host fails
 *      until it is listed;
 *   3. the BEHAVIOUR proof opens Share from the Skill page: on top, focus inside,
 *      Escape closes Share only, and a share change keeps the page with the Skill
 *      re-read from GET /skills/:id.
 */
import '@testing-library/jest-dom/vitest';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Whole-page render with the real Skill page and Share dialog. The budget is per
// file and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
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
import type { Skill, SkillVersion } from '../../types/skill';
import { skillDetailRoute } from '../../pages/SkillDetailPage';

const SRC = path.join(process.cwd(), 'src');
const relative = (file: string) => path.relative(SRC, file).split(path.sep).join('/');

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
      if (declared) found.push({ file: relative(file), selector: match[1].trim().replace(/\s+/g, ' '), zIndex: declared[1].replace(/\s*!important$/, '') });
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
 * The sheet-level layers: dialogs and side sheets opened from inside a window, all
 * on --z-sheet. They are what is being placed, never what Share must beat. The
 * step-up backdrop draws inside Share's own box (Share's stacking context), so its
 * literal layer only ever competes with Share's own content.
 */
// E1185 V-10 B1: the full-screen table opens from inside windows too, on the sheet layer.
const SHEET_LEVEL = ['.change-request-scrim', '.share-dialog-backdrop', '.table-expand-dialog-backdrop'];
const INSIDE_SHARE = ['.stepup-backdrop'];
const OVERLAY_SELECTOR = /overlay|modal|scrim|backdrop/i;

describe('the Share dialog layer', () => {
  const tokens = rootTokens();
  const rules = zIndexRules();
  const share = rules.filter((rule) => rule.selector === '.share-dialog-backdrop');
  const windows = rules.filter((rule) => OVERLAY_SELECTOR.test(rule.selector)
    && !SHEET_LEVEL.includes(rule.selector) && !INSIDE_SHARE.includes(rule.selector));
  const coveredAt = (layer: number) => windows
    .map((rule) => ({ where: `${rule.file} ${rule.selector}`, layer: resolve(rule.zIndex, tokens) }))
    .filter((rule) => rule.layer >= layer);

  test('the backdrop is declared once, on the sheet layer token', () => {
    expect(share.map((rule) => rule.file)).toEqual(['components/access/ShareDialog.css']);
    expect(share[0].zIndex).toBe('var(--z-sheet)');
  });

  test('the census sees the window overlays Share is meant to beat (non-vacuous)', () => {
    // Windows draw on .modal-overlay: 1000 on the desktop, 10000 !important on a
    // phone; the Project resources editor is the highest window, at 10200.
    expect(windows.filter((rule) => rule.selector === '.modal-overlay').map((rule) => resolve(rule.zIndex, tokens)))
      .toEqual(expect.arrayContaining([1000, 10000]));
    expect(windows.map((rule) => resolve(rule.zIndex, tokens))).toEqual(expect.arrayContaining([10200]));
    expect(windows.length).toBeGreaterThan(8);
  });

  test('the backdrop sits above every window overlay, scrim and backdrop in the estate', () => {
    const above = resolve(share[0].zIndex, tokens);
    const covered = coveredAt(above);
    expect(covered, `Share (layer ${above}) is drawn under: ${JSON.stringify(covered)}`).toEqual([]);
  });

  test('negative control: the old modal-layer value is drawn under a window overlay', () => {
    const old = resolve('calc(var(--z-modal) + 50)', tokens);
    expect(old).toBe(450);
    expect(coveredAt(old).map((rule) => rule.where)).toEqual(expect.arrayContaining([
      expect.stringMatching(/ \.modal-overlay$/),
    ]));
  });

  test("the step-up stays inside Share's box: rendered in the dialog body, never portalled", () => {
    const dialog = fs.readFileSync(path.join(SRC, 'components/access/ShareDialog.tsx'), 'utf8');
    const stepUp = fs.readFileSync(path.join(SRC, 'components/access/StepUpDialog.tsx'), 'utf8');
    const retry = fs.readFileSync(path.join(SRC, 'components/access/useStepUpRetry.tsx'), 'utf8');
    expect(dialog.split('{retryDialog}')).toHaveLength(2);
    const inner = dialog.indexOf('const innerContent = (');
    expect(inner).toBeGreaterThan(0);
    expect(dialog.indexOf('{retryDialog}')).toBeGreaterThan(inner);
    expect(dialog.indexOf('{retryDialog}')).toBeLessThan(dialog.indexOf('const modal = ('));
    expect(dialog).toMatch(/className="share-dialog-modal"[\s\S]*\{innerContent\}/);
    expect(stepUp).not.toMatch(/createPortal/);
    expect(retry).not.toMatch(/createPortal/);
    expect(rules.filter((rule) => rule.selector === '.stepup-backdrop').map((rule) => rule.file))
      .toEqual(['components/access/StepUpDialog.css']);
  });
});

// ---------------------------------------------------------------------------
// 2. The host census: every host of Share, and what draws behind it.
// ---------------------------------------------------------------------------

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

type Host = 'page' | 'page tab' | 'inline detail' | 'window';

describe('every host of the Share dialog', () => {
  // A new host fails this census until it is listed with what draws behind it.
  // A window host must also have a behaviour proof (section 3).
  const EXPECTED: Record<string, Host[]> = {
    // The Knowledge page's Access tab, drawn in the page's own tabpanel.
    'components/knowledge/KnowledgeAccess.tsx': ['page tab'],
    // The Project page header button, and the Access tab's embedded dialog.
    'components/projects/ProjectDetailView.tsx': ['page', 'page tab'],
    // The Skill page header button, and its Access & sharing tab's embedded dialog (design SK-S2).
    'pages/SkillDetailPage.tsx': ['page'],
    'pages/skill/SkillAccess.tsx': ['page tab'],
    // The Blueprint detail, drawn inline beside the list.
    'pages/BlueprintsPage.tsx': ['inline detail'],
    'pages/PhaseDetailPage.tsx': ['page'],
    'pages/ReportDetailPage.tsx': ['page'],
    'pages/TaskDetailPage.tsx': ['page'],
  };
  // The Skill pop-up was the last window host; it is gone (design SK-S2).
  const PROVEN_WINDOWS: string[] = [];
  const read = (file: string) => fs.readFileSync(path.join(SRC, file), 'utf8');

  test('the hosts are exactly the listed ones', () => {
    const hosts = sourceFiles(SRC)
      .map(relative)
      .filter((file) => !['components/access/ShareButton.tsx', 'components/access/ShareDialog.tsx'].includes(file))
      .filter((file) => /<(ShareButton|ShareDialog)\b/.test(read(file)))
      .sort();
    expect(hosts).toEqual(Object.keys(EXPECTED).sort());
  });

  test('a page, page tab or inline-detail host is not drawn inside a window overlay', () => {
    const notWindows = Object.entries(EXPECTED).filter(([, kinds]) => !kinds.includes('window')).map(([file]) => file);
    expect(notWindows.length).toBeGreaterThan(3);
    for (const file of notWindows) expect(read(file), file).not.toMatch(/modal-overlay|aria-modal/);
  });

  test('the Project page tab embeds the dialog in its own tabpanel', () => {
    expect(read('components/projects/ProjectDetailView.tsx')).toMatch(/<ShareDialog\b[^>]*?\bembedded\b/);
  });

  test('the Skill page tab embeds the dialog in its own section', () => {
    expect(read('pages/skill/SkillAccess.tsx')).toMatch(/<ShareDialog\b[^>]*?\bembedded\b/);
  });

  test('every window host is drawn on a window overlay and has a behaviour proof', () => {
    const windows = Object.entries(EXPECTED).filter(([, kinds]) => kinds.includes('window')).map(([file]) => file);
    // No window host is left: the list is exactly empty ...
    expect(windows).toEqual(PROVEN_WINDOWS);
    expect(windows).toEqual([]);
    for (const file of windows) expect(read(file), file).toMatch(/className="modal-overlay"/);
    // ... and the census is not vacuous: it found the Project, Skill, Task, Report and Phase hosts.
    expect(Object.keys(EXPECTED)).toEqual(expect.arrayContaining([
      'components/projects/ProjectDetailView.tsx', 'pages/SkillDetailPage.tsx', 'pages/skill/SkillAccess.tsx',
      'pages/TaskDetailPage.tsx', 'pages/ReportDetailPage.tsx', 'pages/PhaseDetailPage.tsx',
    ]));
  });
});

// ---------------------------------------------------------------------------
// 3. The behaviour a person meets: Share opened from the Skill page.
// ---------------------------------------------------------------------------

const SKILL_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const REVISION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const ALICE_ID = '33333333-3333-4333-8333-333333333333';
const GRANT_ID = '55555555-5555-4555-8555-555555555555';
const version: SkillVersion = {
  id: 'v1', skill_id: SKILL_ID, version: 1, content_sha256: 'a'.repeat(64), description: 'Reviews plans',
  category: null, tags: [], config: {}, provenance: 'human-authored', source_uri: null,
  created_by_principal_id: OWNER_ID, created_at: '2026-10-08T20:00:00.000Z', status: 'published',
  status_note: null, status_changed_at: '2026-10-08T20:00:00.000Z',
};
const skill = {
  id: SKILL_ID, name: 'terraform-review', is_global: false, current_published_version_id: 'v1', revision: REVISION,
  created_at: version.created_at, updated_at: version.created_at, current_version: version,
  published_version: version, version: 1, status: 'published', category: null,
  description: version.description, tags: [], config: {}, provenance: 'human-authored', content_sha256: version.content_sha256,
} as Skill;
// What GET /skills/:id answers after the share change: a visibly different Skill, so the
// proof sees the page show the re-read Skill rather than its first read.
const reread = { ...skill, is_global: true, revision: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' } as Skill;

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const snapshot = {
  success: true,
  object: { type: 'skill', id: SKILL_ID, title: 'terraform-review', status: 'active', restrictedAccess: false, phaseRestrictedAccess: false, projectId: null, projectName: null, phaseId: null },
  owner: { id: OWNER_ID, handle: 'owner', displayName: 'Skill Owner', kind: 'human' },
  viewer: { effectiveTier: 'owner', delegableRoles: ['admin', 'manager', 'user'], maxExpiryAt: null, maxExpiryByRole: {}, accountRoleCeiling: 'standard', canManage: true, canTransferOwner: true, mySources: [] },
  roleGrants: [{ id: GRANT_ID, subjectType: 'account', subjectId: ALICE_ID, subjectLabel: 'Alice', subjectHandle: 'alice', subjectStatus: 'active', accountRoleCeiling: 'standard', role: 'user', expiresAt: null, grantedByPrincipalId: OWNER_ID, grantedByLabel: 'Skill Owner', createdAt: '2026-11-18T00:00:00Z', updatedAt: '2026-11-18T00:00:00Z', editableByViewer: true }],
  legacyVerbGrants: [],
  inheritedSummary: null,
  effectivePeople: [],
  truncatedMemberCount: 0,
};

const calls: Array<{ method: string; url: string }> = [];
const realOffsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
let skillReads = 0;

beforeEach(() => {
  calls.length = 0;
  skillReads = 0;
  // jsdom lays nothing out, so every element reports offsetParent null and the focus
  // trap (which skips elements with no offsetParent) finds nothing to focus.
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return (this as HTMLElement).parentElement; } });
  vi.mocked(authenticatedFetch).mockReset();
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    // The page's first read answers the Skill; every re-read answers the changed one.
    if (method === 'GET' && url === `/skills/${SKILL_ID}`) return reply({ success: true, skill: skillReads++ === 0 ? skill : reread });
    if (method === 'GET' && url === `/skills/${SKILL_ID}/versions/1/content`) return reply({ success: true, version: { ...version, skill_md: 'Review the plan.' } });
    if (method === 'GET' && url === `/object-access/skill/${SKILL_ID}`) return reply(snapshot);
    if (url.startsWith('/object-access/shareable-targets')) return reply({ success: true, groups: [], people: [] });
    if (method === 'DELETE' && url === `/object-access/skill/${SKILL_ID}/grants/${GRANT_ID}`) {
      return reply({ success: true, changes: [], authoredActiveGrantCount: 0 });
    }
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

async function openShareFromSkill() {
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={[`/skills/${SKILL_ID}`]}><Routes>{skillDetailRoute()}</Routes></MemoryRouter>);
  const page = (await screen.findByRole('heading', { level: 1, name: 'terraform-review' })).closest('.object-page') as HTMLElement;
  await waitFor(() => expect(within(page).getByText('Review the plan.')).toBeInTheDocument());
  const opener = within(page).getByRole('button', { name: 'Share' });
  await user.click(opener);
  const share = await screen.findByRole('dialog', { name: /^Share .*terraform-review/ });
  return { user, page, opener, share };
}

describe('Share opened from the Skill page', () => {
  test('is on top of the page, has focus, and Escape closes Share only', async () => {
    const { user, page, opener, share } = await openShareFromSkill();

    // On top: its backdrop is a direct child of <body>, outside the page.
    const backdrop = share.parentElement as HTMLElement;
    expect(backdrop).toHaveClass('share-dialog-backdrop');
    expect(backdrop.parentElement).toBe(document.body);
    expect(page.contains(share)).toBe(false);
    expect(page.closest('.modal-overlay')).toBeNull();

    // Usable: nothing makes it inert, and focus moved into it.
    expect(blockedBy(share)).toBeNull();
    await waitFor(() => expect(share.contains(document.activeElement)).toBe(true));

    // Escape closes Share and nothing behind it; focus is back on the opener.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Share / })).toBeNull());
    expect(screen.getByRole('heading', { level: 1, name: 'terraform-review' })).toBeInTheDocument();
    expect(document.activeElement).toBe(opener);
  });

  test('a share change keeps the Skill page and replaces its Skill with GET /skills/:id', async () => {
    const { user, page, share } = await openShareFromSkill();
    const header = page.querySelector('.object-page-header') as HTMLElement;
    expect(within(header).queryByText('Global')).toBeNull();

    await user.click(await within(share).findByRole('button', { name: 'Revoke access for Alice' }));
    await waitFor(() => expect(calls.filter((call) => call.method === 'GET' && call.url === `/skills/${SKILL_ID}`)).toHaveLength(2));

    // The page and Share are both still open, and the page shows the re-read Skill.
    expect(screen.getByRole('heading', { level: 1, name: 'terraform-review' })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /^Share .*terraform-review/ })).toBeInTheDocument();
    await waitFor(() => expect(within(header).getByText('Global')).toBeInTheDocument());
    expect(calls.filter((call) => call.method === 'DELETE')).toEqual([
      { method: 'DELETE', url: `/object-access/skill/${SKILL_ID}/grants/${GRANT_ID}` },
    ]);
  });

  test('a share change that leaves the Skill unreadable (concealed 404) shows Skill not found', async () => {
    const serve = vi.mocked(authenticatedFetch).getMockImplementation()!;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input).replace(/^.*?\/api(?=\/)/, '');
      if ((init?.method ?? 'GET').toUpperCase() === 'GET' && url === `/skills/${SKILL_ID}` && skillReads > 0) {
        calls.push({ method: 'GET', url });
        return reply({ success: false, error: 'Skill not found' }, 404);
      }
      return serve(input, init);
    });
    const { user, share } = await openShareFromSkill();
    await user.click(await within(share).findByRole('button', { name: 'Revoke access for Alice' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Skill not found' })).toBeInTheDocument();
    expect(calls.filter((call) => call.method === 'GET' && call.url === `/skills/${SKILL_ID}`)).toHaveLength(2);
  });
});
