// @vitest-environment jsdom
/**
 * The object page header guard (design SK-S1, section 5.1; deviation D-1).
 *
 * The SK-FIX cure (card 5ff1b997), generalised to every object page: the
 * actions row wraps, its items keep their own width, and button labels do not
 * wrap. `.btn` sets `white-space: normal; overflow-wrap: anywhere` (Button.css),
 * so without the guard a squeezed button shrinks until its label breaks letter
 * by letter.
 *
 * Vitest applies no layout and jsdom's computed style ignores specificity and
 * media queries, so the cascade is resolved here from the stylesheets
 * themselves: first per rule (desktop rules outside any media block; phone
 * rules inside a max-width block at or under 768 px), then against a RENDERED
 * header at 320 px with four long labels, where every rule in the estate that
 * matches an element is weighed by specificity.
 */
import '@testing-library/jest-dom/vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: () => () => undefined, connected: false }),
}));

import { authenticatedFetch } from '../../utils/auth';
import { Button } from '../Button';
import { ProjectDetailView } from '../projects/ProjectDetailView';
import type { Project } from '../../types/project';
import { ObjectPageShell } from './ObjectPageShell';
import { skillDetailRoute } from '../../pages/SkillDetailPage';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', '..');
const read = (file: string) => readFileSync(file, 'utf-8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule { file: string; media: string | null; selector: string; body: string; order: number }

/** Every style rule of a stylesheet with the at-rule it sits in (null outside one). */
function rules(file: string): Rule[] {
  const css = read(file).replace(/@import[^;]*;/g, '');
  const found: Rule[] = [];
  const open: Array<{ head: string; bodyStart: number; atRule: boolean }> = [];
  let start = 0;
  for (let i = 0; i < css.length; i += 1) {
    if (css[i] === '{') {
      const head = css.slice(start, i).trim().replace(/\s+/g, ' ');
      open.push({ head, bodyStart: i + 1, atRule: head.startsWith('@') });
      start = i + 1;
    } else if (css[i] === '}') {
      const block = open.pop();
      if (block && !block.atRule) {
        const parent = [...open].reverse().find((candidate) => candidate.atRule);
        found.push({ file: relative(SRC, file), media: parent ? parent.head : null, selector: block.head, body: css.slice(block.bodyStart, i), order: found.length });
      }
      start = i + 1;
    }
  }
  return found;
}

function stylesheets(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return stylesheets(full);
    return entry.name.endsWith('.css') ? [full] : [];
  });
}

const OWN = join(HERE, 'ObjectPageShell.css');
const own = rules(OWN);
const estate = stylesheets(SRC).flatMap(rules);
const widthOf = (media: string, side: 'max' | 'min') =>
  [...media.matchAll(new RegExp(`${side}-width:\\s*(\\d+)px`, 'g'))].map((match) => Number(match[1]));
const phoneMedia = (media: string | null) => media !== null && widthOf(media, 'max').length > 0
  && widthOf(media, 'max').every((width) => width <= 768 && width >= 320);
const declared = (body: string, property: string) => {
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+?)\\s*(?:;|$)`).exec(body);
  return match ? match[1] : null;
};
const ownRule = (selector: string) => {
  const rule = own.find((candidate) => candidate.media === null && candidate.selector === selector);
  expect(rule, `${selector} is missing from ObjectPageShell.css`).toBeDefined();
  return rule!.body;
};

// The shell's own header classes, and the Project's own classes that sit on
// the same elements (classPrefix "project-detail"): a rule on either reaches it.
const HEADER_OR_ACTIONS = /\.(object-page-(actions|header)|project-detail-(actions|header|page-header))(?![\w-])/;
const ACTIONS = /\.(object-page-actions|project-detail-actions)(?![\w-])/;
const ENDS_ON_HEADER_OR_ACTIONS = /\.(object-page-(actions|header)|project-detail-(actions|header|page-header))\s*$/;

describe('the object page header actions', () => {
  test('the stylesheet was read (non-vacuous)', () => {
    expect(own.length).toBeGreaterThan(25);
    expect(estate.length).toBeGreaterThan(own.length);
    expect(own.some((rule) => phoneMedia(rule.media))).toBe(true);
  });

  test('the row wraps instead of squeezing its buttons', () => {
    const body = ownRule('.object-page-actions');
    expect(declared(body, 'display')).toBe('flex');
    expect(declared(body, 'flex-wrap')).toBe('wrap');
    expect(declared(body, 'white-space')).toBe('nowrap');
    // The header row the actions sit in wraps too, at every width.
    expect(declared(ownRule('.object-page-header'), 'flex-wrap')).toBe('wrap');
  });

  test('every action keeps its own width', () => {
    expect(declared(ownRule('.object-page-actions > *'), 'flex-shrink')).toBe('0');
  });

  test('a button label never breaks, inside a word or between words', () => {
    const body = ownRule('.object-page-actions .btn');
    expect(declared(body, 'white-space')).toBe('nowrap');
    expect(declared(body, 'overflow-wrap')).toBe('normal');
    expect(declared(body, 'word-break')).toBe('keep-all');
  });

  for (const width of ['desktop', 'phone'] as const) {
    test(`at ${width} width no rule in the estate undoes it`, () => {
      const applies = (rule: Rule) => (width === 'desktop' ? rule.media === null : rule.media === null || phoneMedia(rule.media));
      const reaching = estate.filter((rule) => applies(rule) && HEADER_OR_ACTIONS.test(rule.selector));
      expect(reaching.length).toBeGreaterThanOrEqual(6);
      const undone = reaching.flatMap((rule) => {
        const faults: string[] = [];
        const where = `${rule.file}${rule.media ? ` ${rule.media}` : ''} ${rule.selector}`;
        if (ENDS_ON_HEADER_OR_ACTIONS.test(rule.selector) && declared(rule.body, 'flex-wrap') === 'nowrap') faults.push(`${where}: flex-wrap nowrap`);
        if (ACTIONS.test(rule.selector)) {
          if (/^(normal|pre-wrap|pre-line|break-spaces)$/.test(declared(rule.body, 'white-space') ?? '')) faults.push(`${where}: white-space wraps`);
          if (/anywhere|break-word/.test(declared(rule.body, 'overflow-wrap') ?? '')) faults.push(`${where}: overflow-wrap breaks words`);
          if (/break-all|break-word/.test(declared(rule.body, 'word-break') ?? '')) faults.push(`${where}: word-break breaks words`);
          if (/^[1-9]/.test(declared(rule.body, 'flex-shrink') ?? '')) faults.push(`${where}: flex-shrink lets it squeeze`);
        }
        return faults;
      });
      expect(undone).toEqual([]);
    });
  }

  test('the cure outranks the control-kit button: a descendant rule beats the bare .btn rule', () => {
    // `.object-page-actions .btn` is (0,2,0); Button.css sets the wrapping on `.btn` (0,1,0).
    const button = rules(join(SRC, 'components', 'Button.css')).find((rule) => rule.media === null && rule.selector === '.btn');
    expect(button && declared(button.body, 'white-space')).toBe('normal');
    expect(button && declared(button.body, 'overflow-wrap')).toBe('anywhere');
    // No other stylesheet styles the shell's own classes.
    const elsewhere = estate.filter((rule) => rule.file !== relative(SRC, OWN) && /\.object-page(?![\w])/.test(rule.selector));
    expect(elsewhere.map((rule) => `${rule.file} ${rule.selector}`)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The rendered check at 320 px: the real DOM, every matching rule in the estate.
// ---------------------------------------------------------------------------

const VIEWPORT = 320;
const appliesAt = (media: string | null) => {
  if (media === null) return true;
  if (!/^@media\b/.test(media)) return !/^@(keyframes|font-face|page)\b/.test(media);
  if (/\bprint\b/.test(media) && !/\bscreen\b/.test(media)) return false;
  return widthOf(media, 'max').every((width) => VIEWPORT <= width) && widthOf(media, 'min').every((width) => VIEWPORT >= width);
};

/** Top-level comma split of a selector list. */
const selectorsOf = (list: string) => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === '(') depth += 1;
    else if (list[i] === ')') depth -= 1;
    else if (list[i] === ',' && depth === 0) { parts.push(list.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(list.slice(start).trim());
  return parts.filter(Boolean);
};

/** (ids, classes/attributes/pseudo-classes, types), the order CSS weighs them. */
const specificity = (selector: string): number => {
  const bare = selector.replace(/:where\([^)]*\)/g, ' ').replace(/::[\w-]+/g, ' ');
  const ids = (bare.match(/#[\w-]+/g) ?? []).length;
  const classes = (bare.match(/\.[\w-]+|\[[^\]]*\]|:(?!not\(|is\()[\w-]+/g) ?? []).length;
  const types = (bare.replace(/#[\w-]+|\.[\w-]+|\[[^\]]*\]|:[\w-]+/g, ' ').match(/(?:^|[\s>+~(])[a-zA-Z][\w-]*/g) ?? []).length;
  return ids * 10000 + classes * 100 + types;
};

const INHERITED = new Set(['white-space', 'overflow-wrap', 'word-break']);
const INITIAL: Record<string, string> = { 'white-space': 'normal', 'overflow-wrap': 'normal', 'word-break': 'normal', 'flex-shrink': '1', 'flex-wrap': 'nowrap' };
const live = estate.filter((rule) => appliesAt(rule.media));
const census = { evaluated: 0, unmatchable: 0 };

/** The cascaded value of one property on one rendered element, from every rule in the estate. */
function cascaded(element: Element, property: string): string {
  const candidates: Array<{ value: string; important: boolean; weight: number; file: string; order: number }> = [];
  for (const rule of live) {
    const value = declared(rule.body, property);
    if (value === null) continue;
    for (const selector of selectorsOf(rule.selector)) {
      census.evaluated += 1;
      let hit = false;
      try { hit = element.matches(selector); } catch { census.unmatchable += 1; }
      if (hit) candidates.push({ value: value.replace(/\s*!important\s*$/, ''), important: /!important\s*$/.test(value), weight: specificity(selector), file: rule.file, order: rule.order });
    }
  }
  if (candidates.length === 0) {
    if (INHERITED.has(property) && element.parentElement) return cascaded(element.parentElement, property);
    return INITIAL[property];
  }
  const rank = (candidate: typeof candidates[number]) => (candidate.important ? 1e9 : 0) + candidate.weight;
  const top = Math.max(...candidates.map(rank));
  const tied = candidates.filter((candidate) => rank(candidate) === top);
  if (new Set(tied.map((candidate) => candidate.value)).size === 1) return tied[0].value;
  // Equal weight in one stylesheet: the later rule wins. Across stylesheets the
  // load order is not knowable here, so a disagreement is reported, not guessed.
  if (new Set(tied.map((candidate) => candidate.file)).size === 1) return tied.sort((a, b) => a.order - b.order)[tied.length - 1].value;
  return `ambiguous(${tied.map((candidate) => `${candidate.file}:${candidate.value}`).join(' | ')})`;
}

const LONG_LABELS = ['View the complete context', 'Share with another person', 'Request a change to access', 'Archive this whole object'];

function renderSqueezedHeader(classPrefix?: string) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: VIEWPORT });
  window.dispatchEvent(new Event('resize'));
  render(
    <MemoryRouter initialEntries={['/things/t-1']}>
      <ObjectPageShell<'overview'>
        noun="Thing"
        classPrefix={classPrefix}
        header={{
          backTo: '/things',
          backLabel: 'Things',
          title: 'A Thing whose name is long enough to need the room',
          actions: <>{LONG_LABELS.map((label) => <Button key={label} variant="secondary" size="compact">{label}</Button>)}</>,
        }}
        sections={[{ key: 'overview', path: '', label: 'Overview' }]}
        pathFor={() => '/things/t-1'}
        activeSection="overview"
        titleFor={(label) => `Thing · ${label}`}
      >
        <p>Body</p>
      </ObjectPageShell>
    </MemoryRouter>,
  );
}

function squeezeFaults(): string[] {
  const actions = document.querySelector('.object-page-actions')!;
  const header = actions.closest('header')!;
  const faults: string[] = [];
  const expectValue = (element: Element, property: string, wanted: string) => {
    const value = cascaded(element, property);
    if (value !== wanted) faults.push(`${element.tagName.toLowerCase()}.${[...element.classList].join('.')} ${property}: ${value} (wanted ${wanted})`);
  };
  expectValue(header, 'flex-wrap', 'wrap');
  expectValue(actions, 'flex-wrap', 'wrap');
  for (const item of [...actions.children]) expectValue(item, 'flex-shrink', '0');
  const buttons = [...actions.querySelectorAll('.btn')];
  if (buttons.length < 3) faults.push(`only ${buttons.length} buttons in the actions row`);
  for (const button of buttons) {
    // The label text sits in the button's own text span; both must keep it whole.
    for (const element of [button, ...button.querySelectorAll('span')]) {
      expectValue(element, 'white-space', 'nowrap');
      expectValue(element, 'overflow-wrap', 'normal');
      expectValue(element, 'word-break', 'keep-all');
    }
  }
  return faults;
}

describe('the object page header, rendered at 320 px', () => {
  afterEach(cleanup);

  test('at 320 px four long labels stay whole on the neutral shell', () => {
    renderSqueezedHeader();
    expect(document.querySelector('.object-page-actions')!.children).toHaveLength(4);
    expect(squeezeFaults()).toEqual([]);
  });

  test('at 320 px four long labels stay whole on the Project classes', () => {
    renderSqueezedHeader('project-detail');
    expect(document.querySelector('.object-page-actions.project-detail-actions')!.children).toHaveLength(4);
    expect(squeezeFaults()).toEqual([]);
  });

  test('at 320 px the Project page header keeps its labels whole', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: VIEWPORT });
    vi.mocked(authenticatedFetch).mockImplementation(async () => new Response(JSON.stringify({ success: true }), { status: 200 }));
    const project = {
      id: '7c1de0a2-52a2-4b2f-9c93-2f5a1c7c9d40', name: 'Demo project', description: '', status: 'active',
      ownerPrincipalId: null, is_hidden: false, revision: 'rev-1', created_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z',
    } as Project;
    render(<MemoryRouter><ProjectDetailView project={project} section="overview" onUnavailable={() => undefined} /></MemoryRouter>);
    await screen.findByRole('heading', { level: 1, name: 'Demo project' });
    const actions = document.querySelector('.object-page-actions')!;
    expect(actions).toHaveClass('project-detail-actions');
    expect(actions.closest('header')).toHaveClass('project-detail-page-header', 'object-page-header');
    expect(squeezeFaults()).toEqual([]);
  });

  test('at 320 px the Skill page header keeps its labels whole', async () => {
    // Design SK-S2: the Skill pop-up's header cure (card 5ff1b997) now comes from the shell.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: VIEWPORT });
    const id = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
    const skill = { id, name: 'A Skill whose name is long enough to need the room', is_global: true, current_version: null, published_version: null, tags: [] };
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith(`/skills/${id}`)) return new Response(JSON.stringify({ success: true, skill }), { status: 200 });
      if (url.endsWith('/principals/me')) {
        return new Response(JSON.stringify({ success: true, principal: { id: 'me', kind: 'human', handle: 'me', status: 'active' }, scopes: ['root'] }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });
    render(<MemoryRouter initialEntries={[`/skills/${id}`]}><Routes>{skillDetailRoute()}</Routes></MemoryRouter>);
    await screen.findByRole('link', { name: 'New draft' });
    const actions = document.querySelector('.object-page-actions')!;
    // View context, Share, Request a change and New draft: four long-enough labels.
    expect(actions.querySelectorAll('.btn').length).toBeGreaterThanOrEqual(4);
    expect(squeezeFaults()).toEqual([]);
  });

  test('the rendered check weighed the estate (non-vacuous)', () => {
    renderSqueezedHeader('project-detail');
    census.evaluated = 0;
    census.unmatchable = 0;
    squeezeFaults();
    expect(census.evaluated).toBeGreaterThan(500);
    expect(census.unmatchable).toBeLessThan(census.evaluated / 10);
    // The bare .btn rule is among the matches and loses on specificity, not by omission.
    const button = screen.getByRole('button', { name: LONG_LABELS[0] });
    expect(live.some((rule) => rule.selector === '.btn' && button.matches(rule.selector))).toBe(true);
  });
});
