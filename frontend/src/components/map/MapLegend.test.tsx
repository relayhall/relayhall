// @vitest-environment jsdom
/**
 * What binds the legend to what the Map draws (card af674b06, E682).
 *
 * A sample uses the Map's classes, so it repaints with them. The legend's WORDS
 * cannot, so this file resolves a cascade over the text of every stylesheet under
 * src/ (mapLegendCascade.ts) and requires the declared values the words rest on.
 *
 * BOUND, each with a mutant below that goes red on its own:
 * - each entry's declared colour and dash, on the Map (rectangular and branched,
 *   each Theme) and in the legend, with !important, specificity, source order
 *   within a sheet, :is/:where/:not and the longhands of each property;
 * - a task card on the Map with every status and priority, on its real class list;
 * - a rule in another sheet that ties a drawn rule, reported as depending on load
 *   order, because bundle order cannot be known here;
 * - rules in @media, @supports and @container that repaint a drawn element;
 * - a token in variables.css given another value away from the theme blocks;
 * - every painting rule in the Map's families (FAMILY), selector by selector: it
 *   has an entry, or a reason and the exact values it paints today;
 * - colour, fill and dash written inline in the drawing files listed below.
 *
 * NOT BOUND:
 * - computed values and inheritance: this reads declarations, it draws nothing;
 * - values set while running: a deployment's accent colour (the legend says so),
 *   the fade opacities, ArchiveMotionPlane's timing variable, and the rolled-up
 *   line's strokeWidth attribute, which the stylesheet outranks;
 * - a rule outside FAMILY whose ancestors are not in the modelled page chain;
 * - hover and focus rules, beyond what the census records of them;
 * - whether a word reads well: colour words are checked only against each Theme's
 *   hue, in broad ranges;
 * - styles in frontend/index.html, which is outside the sheets this file reads;
 * - a painting property added to a selector an entry already uses, when the entry
 *   states nothing about that property, such as box-shadow or opacity;
 * - the word "faded" on the completed row: `opacity: 1 !important` there stays green;
 * - the meaning sentences: swapping the meaning of two rows or regions stays green;
 * - contrast, except the on-fill ink on the solid priority chips: the translucent L
 *   chip is not checked.
 */
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { ThemeProvider } from '../../contexts/ThemeContext';
import { MapLegend } from './MapLegend';
import { MapView } from './MapView';
import { fetchMapGraph, type MapGraphResponse } from './mapGraphApi';
import {
  COLOUR_WORD,
  DASH_WORD,
  EDGE_STATE_BY_UPSTREAM,
  MAP_LEGEND,
  MAP_LEGEND_INTRO,
  edgeStateMeaning,
  edgeStateOfUpstream,
} from './mapLegend';
import { MAP_LEGEND_NOT_EXPLAINED, auditMapLegend, inksOf, inlinePaint, readSheets } from './mapLegendCascade';

// Runs axe and renders the whole Map page (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

vi.mock('./mapGraphApi', () => ({ fetchMapGraph: vi.fn() }));
vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: () => () => {}, connected: false, send: () => {} }),
}));

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(join(HERE, path), 'utf-8').replace(/\r\n/g, '\n');
const ALL_SHEETS = readSheets(join(HERE, '../..'));
const MAP = 'components/map/MapView.css';
const CARD = 'components/tasks/TaskCard.css';
const MODAL = 'components/projects/ProjectDetailView.css';
const SHEETS = { map: ALL_SHEETS[MAP], card: ALL_SHEETS[CARD], variables: ALL_SHEETS['styles/variables.css'] };

const audit = (sheets = ALL_SHEETS, sections = MAP_LEGEND, notExplained = MAP_LEGEND_NOT_EXPLAINED) =>
  auditMapLegend(sheets, sections, notExplained);
/** The real sheets with one edit; the edit must have landed. */
const edited = (sheet: string, from: string, to: string) => {
  expect(ALL_SHEETS[sheet], `${sheet} does not contain ${from}`).toContain(from);
  return { ...ALL_SHEETS, [sheet]: ALL_SHEETS[sheet].replace(/\r\n/g, '\n').replace(from, to) };
};
const appended = (sheet: string, text: string) => ({ ...ALL_SHEETS, [sheet]: `${ALL_SHEETS[sheet]}\n${text}\n` });

describe('the legend against every stylesheet under src/', () => {
  test('TaskCard.css scopes every .priority-* rule under .task-card and styles priority-low with opaque neutral surface', () => {
    const cardCss = ALL_SHEETS[CARD];
    expect(cardCss).not.toMatch(/^\.priority-(urgent|high|normal|low|someday)\b/m);
    expect(cardCss).toContain('.task-card .priority-low');
    expect(cardCss).toContain('background: var(--bg-chip-neutral);');
  });

  test('ml1: unused .map-lane-ring, .map-lane-progress-text, and .map-organic-branch selectors are removed from MapView.css', () => {
    const mapCss = ALL_SHEETS[MAP];
    expect(mapCss).not.toContain('.map-lane-ring');
    expect(mapCss).not.toContain('.map-lane-progress-text');
    expect(mapCss).not.toContain('.map-organic-branch');
  });

  test('it reads the sheets the bundle draws from', () => {
    expect(Object.keys(ALL_SHEETS).length).toBeGreaterThan(50);
    expect(ALL_SHEETS).toHaveProperty(MODAL);
  });

  test('every entry\'s words match the cascade, and every painting rule is accounted for', () => {
    expect(audit()).toEqual([]);
  });

  test('a task card with any priority keeps the look of its status', () => {
    // The class sits on the card itself (TaskCard), so this is the real class list.
    expect(read('../tasks/TaskCard.tsx')).toContain('`task-card task-card-compact task-card--${density} ${getPriorityClass()}`');
  });

  test('MUTANT: a colour changed in the drawing rule goes red', () => {
    const sheets = edited(MAP, '.map-edge--dammed {\n  stroke: var(--status-danger);', '.map-edge--dammed {\n  stroke: var(--status-success);');
    expect(audit(sheets).join('\n')).toMatch(/dependency-dammed: .* stroke is var\(--status-success\)/);
  });

  test('MUTANT: a line style changed in the drawing rule goes red', () => {
    const sheets = edited(MAP, 'stroke-dasharray: 6 5;', 'stroke-dasharray: 9 2;');
    expect(audit(sheets).join('\n')).toMatch(/knowledge: .* stroke-dasharray is 9 2/);
  });

  test('MUTANT: a tile status and a card status changed in their rules go red', () => {
    const tile = edited(MAP, '.map-tile--shape[data-status="review"] {\n  border-color: var(--status-review);', '.map-tile--shape[data-status="review"] {\n  border-color: var(--status-idea);');
    expect(audit(tile).join('\n')).toMatch(/tile-review: /);
    const card = edited(CARD, '.task-card--map-detail[data-status="review"] {\n  border-color: var(--status-review);', '.task-card--map-detail[data-status="review"] {\n  border-color: var(--status-idea);');
    expect(audit(card).join('\n')).toMatch(/tile-review: /);
  });

  test('MUTANT: a later rule that outranks a drawn colour goes red', () => {
    const sheets = appended(MAP, '.map-edge--dependency.map-edge--active { stroke: var(--status-idea); }');
    expect(audit(sheets).join('\n')).toMatch(/dependency-active: .* is var\(--status-idea\)/);
  });

  test('MUTANT: another sheet\'s unscoped !important priority rule goes red, on the chip and on the card', () => {
    const sheets = edited(MODAL, '.project-detail-page .priority-high {', '.priority-high {');
    const found = audit(sheets).join('\n');
    expect(found).toMatch(/badge-priority-high: .* background is var\(--accent-soft\)/);
    expect(found).toMatch(/tile-todo: task-card .* priority-high background is var\(--accent-soft\)/);
    const low = audit(edited(MODAL, '.project-detail-page .priority-low {', '.priority-low {')).join('\n');
    expect(low).toMatch(/tile-stuck: task-card .* priority-low background is var\(--overlay-medium\)/);
  });

  test('MUTANT: an !important ink on the priority chip goes red for every solid fill', () => {
    const sheets = edited(CARD, '  color: var(--text-primary);\n  flex-shrink: 0;', '  color: var(--text-primary) !important;\n  flex-shrink: 0;');
    const found = audit(sheets).join('\n');
    for (const priority of ['urgent', 'high', 'normal', 'someday']) {
      expect(found).toMatch(new RegExp(`badge-priority-${priority}: .* color is var\\(--text-primary\\)`));
    }
  });

  test('MUTANT: !important in any sheet beats a stronger selector', () => {
    const sheets = appended('components/tasks/FilterBar.css', '.map-edge { stroke: var(--status-idea) !important; }');
    expect(audit(sheets).join('\n')).toMatch(/dependency-dammed: .* stroke is var\(--status-idea\) from components\/tasks\/FilterBar\.css/);
  });

  test('MUTANT: a stronger plain rule in another sheet goes red', () => {
    const sheets = appended('components/Button.css', '.map-plane .map-edge--satisfied { stroke: var(--status-idea); }');
    expect(audit(sheets).join('\n')).toMatch(/dependency-satisfied: .* stroke is var\(--status-idea\) from components\/Button\.css/);
  });

  test('MUTANT: a rule scoped to one Theme goes red', () => {
    const sheets = appended('components/Button.css', '[data-theme="high-contrast"] .map-edge.map-edge--dammed { stroke: var(--status-idea); }');
    expect(audit(sheets).join('\n')).toMatch(/dependency-dammed: .* stroke is var\(--status-idea\)/);
  });

  test('MUTANT: a rule in another sheet tying a drawn rule depends on load order, and goes red', () => {
    const sheets = appended('components/Button.css', '.map-edge--active { stroke: var(--status-idea); }');
    expect(audit(sheets).join('\n')).toMatch(/dependency-active: .* depends on load order/);
  });

  test.each([
    ['@media', '@media (max-width: 768px) { .map-edge--dammed { stroke: var(--status-idea); } }'],
    ['@supports', '@supports (display: grid) { .map-edge--dammed { stroke: var(--status-idea); } }'],
    ['@container', '@container (max-width: 160px) { .map-edge--dammed { stroke: var(--status-idea); } }'],
  ])('MUTANT: a %s rule that repaints a family goes red', (_name, rule) => {
    expect(audit(appended(MAP, rule)).join('\n')).toMatch(/dependency-dammed: .* is repainted by @/);
  });

  test('MUTANT: an @media rule that paints a family class no entry covers goes red', () => {
    expect(audit(appended(MAP, '@media print { .map-edge--blocked { stroke: var(--status-idea); } }')).join('\n'))
      .toContain('no legend entry explains @media print | .map-edge--blocked');
  });

  test.each([
    ['on the plane', MAP, '.map-plane { --status-danger: var(--status-idea); }'],
    ['on a line, in another sheet', 'components/Button.css', '.map-edge--dammed { --status-danger: var(--status-idea); }'],
    ['inside a media query', MAP, '@media print { :root { --accent-color: var(--status-idea); } }'],
    ['in variables.css, away from the theme blocks', 'styles/variables.css', '.map-view { --status-info: var(--status-idea); }'],
    ['on a colour the tokens read', MAP, '.map-plane { --red-400: var(--status-idea); }'],
  ])('MUTANT: a token redefined %s goes red', (_where, sheet, rule) => {
    expect(audit(appended(sheet, rule)).join('\n')).toMatch(/token --[\w-]+ is redefined by/);
  });

  test('MUTANT: longhand background-color and border colour go red', () => {
    const background = appended(MAP, '.map-tile--shape[data-status="stuck"] { background-color: var(--status-idea-soft); }');
    expect(audit(background).join('\n')).toMatch(/tile-stuck: map-tile--shape background is var\(--status-idea-soft\)/);
    const border = appended(MAP, '.map-tile--shape[data-status="stuck"] { border-left-color: var(--status-idea); }');
    expect(audit(border).join('\n')).toMatch(/tile-stuck: map-tile--shape border-color is var\(--status-idea\)/);
  });

  test('MUTANT: a new state with no legend entry goes red', () => {
    expect(audit(appended(MAP, '.map-edge--blocked { stroke: var(--status-warning); }')))
      .toContain('no legend entry explains .map-edge--blocked');
    expect(audit(appended(MAP, '.map-tile--shape[data-status="parked"] { background: var(--status-idea-soft); }')))
      .toContain('no legend entry explains .map-tile--shape[data-status="parked"]');
    expect(audit(appended(MAP, '.map-phase-ground.map-container--late { fill: var(--status-warning-soft); }')))
      .toContain('no legend entry explains .map-phase-ground.map-container--late');
  });

  test('MUTANT: a new state added by comma to a rule the legend uses goes red', () => {
    const sheets = edited(MAP, '.map-edge--dammed {\n  stroke: var(--status-danger);', '.map-edge--dammed,\n.map-edge--blocked {\n  stroke: var(--status-danger);');
    expect(audit(sheets)).toContain('no legend entry explains .map-edge--blocked');
  });

  test('MUTANT: an entry removed from the legend goes red', () => {
    const without = MAP_LEGEND.map(section => ({
      ...section,
      entries: section.entries.filter(entry => entry.id !== 'dependency-satisfied'),
    }));
    expect(audit(ALL_SHEETS, without).join('\n')).toContain('no legend entry explains .map-edge--satisfied');
  });

  test('MUTANT: a changed colour in an excluded rule goes red', () => {
    const sheets = edited(MAP, '.map-hull {\n  fill: var(--bg-surface);', '.map-hull {\n  fill: var(--status-idea-soft);');
    expect(audit(sheets).join('\n')).toMatch(/exclusion changed: \.map-hull now paints fill: var\(--status-idea-soft\)/);
  });

  test('MUTANT: an excluded @media rule that starts to paint differently goes red', () => {
    const sheets = edited(MAP, '.map-tile--pulsed {\n    animation: none;', '.map-tile--pulsed {\n    animation: none;\n    background: var(--status-idea-soft);');
    expect(audit(sheets).join('\n')).toMatch(/exclusion changed: @media \(prefers-reduced-motion: reduce\) \| \.map-tile--pulsed/);
  });

  test('MUTANT: an exclusion that outlives its rule goes red', () => {
    expect(audit(ALL_SHEETS, MAP_LEGEND, { ...MAP_LEGEND_NOT_EXPLAINED, '.map-edge--gone': { why: 'reason', paint: 'stroke: red' } }))
      .toContain('stale exclusion: .map-edge--gone');
  });
});

describe('colour written in the drawing code, not in a stylesheet', () => {
  const STATED: Readonly<Record<string, readonly string[]>> = {
    'MapView.tsx': ['fill="none"', "strokeDasharray={route.pending ? '3 5' : undefined}"],
    'MapConnection.tsx': ['fill="none"', 'strokeDasharray="3 5"'],
    'MapAggregateCard.tsx': [],
    'MapCardTitle.tsx': [],
    'MapViewportCard.tsx': [],
    '../tasks/TaskCard.tsx': [],
    '../tasks/SubtaskProgressBar.tsx': [],
  };

  test.each(Object.keys(STATED))('%s writes only what the fine-dash row states', file => {
    expect([...new Set(inlinePaint(read(file)))].sort()).toEqual([...STATED[file]].sort());
  });

  test('MUTANT: an inline stroke, fill, dash or style colour is found', () => {
    expect(inlinePaint('<path stroke="red" />')).toEqual(['stroke="red"']);
    expect(inlinePaint('<rect fill={colourOf(x)} />')).toEqual(['fill={colourOf(x)}']);
    expect(inlinePaint('<path strokeDasharray="9 1" />')).toEqual(['strokeDasharray="9 1"']);
    expect(inlinePaint("<path style={{ stroke: 'red' }} />").join()).toContain("stroke: 'red'");
    expect(inlinePaint('element.style.stroke = x;')).toEqual(['style.stroke']);
  });
});

describe('the legend against the drawing code', () => {
  const view = read('MapView.tsx');

  test('the Map takes a line\'s state and a region\'s tint from the shared table', () => {
    expect(view).toMatch(/edgeStateOfUpstream\(tileById\.get\(toId\)\?\.node\.status\)/);
    expect(view).toMatch(/REGION_STATE_CLASS\.stuck/);
    expect(view).toMatch(/REGION_STATE_CLASS\.archived/);
    expect(view).toMatch(/REGION_STATE_CLASS\.complete/);
    expect(edgeStateOfUpstream('stuck')).toBe('dammed');
    expect(edgeStateOfUpstream('review')).toBe('active');
    expect(edgeStateOfUpstream('archived')).toBe('satisfied');
    expect(edgeStateOfUpstream(undefined)).toBe('neutral');
    expect(edgeStateOfUpstream('constructor')).toBe('neutral');
  });

  test('a rolled-up line on the plane carries no state class, as its row says', () => {
    // The row says so because this is what is drawn. Giving these lines a state
    // is a change to the Map; this fails then, so the words change with it.
    expect(view).toContain('className={`map-edge map-edge--${edge.kind} map-edge--aggregate${route.clipped');
  });

  test('every map-edge class the Map emits has an entry or a stated reason', () => {
    const legendClasses = new Set(MAP_LEGEND.flatMap(section => section.entries)
      .flatMap(entry => inksOf(entry).flatMap(ink => ink.className.split(' '))));
    const emitted = [...view.matchAll(/map-edge--([a-z]+)/g)].map(match => `map-edge--${match[1]}`);
    expect(emitted.length).toBeGreaterThan(0);
    for (const name of emitted) {
      const excused = Object.keys(MAP_LEGEND_NOT_EXPLAINED).some(selector => selector.includes(name));
      expect(legendClasses.has(name) || excused, `${name} has no legend entry`).toBe(true);
    }
  });

  test('MUTANT: a changed mapping changes the legend\'s words', () => {
    expect(edgeStateMeaning('active')).toBe('Dependency: the task it depends on is in progress or in review.');
    expect(edgeStateMeaning('satisfied')).toBe('Dependency: the task it depends on is completed or archived.');
    expect(edgeStateMeaning('dammed')).toBe('Dependency: the task it depends on is stuck.');
    expect(edgeStateMeaning('active', { ...EDGE_STATE_BY_UPSTREAM, review: 'neutral' }))
      .toBe('Dependency: the task it depends on is in progress.');
  });
});

describe('the words against the Themes', () => {
  const values = (theme: string) => {
    const start = SHEETS.variables.indexOf(`[data-theme="${theme}"] {`);
    const end = SHEETS.variables.indexOf('\n}', start);
    return SHEETS.variables.slice(start, end);
  };
  const primitive = (name: string) => new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(SHEETS.variables)?.[1];
  const resolveToken = (themeBlock: string, name: string): string | undefined => {
    const value = new RegExp(`${name}:\\s*([^;]+);`).exec(themeBlock)?.[1].trim();
    if (!value) return undefined;
    const reference = /^var\((--[\w-]+)\)$/.exec(value);
    return reference ? resolveToken(themeBlock, reference[1]) ?? primitive(reference[1]) : value;
  };
  const wordOf = (value: string): string => {
    if (value.startsWith('rgba')) return 'grey';
    const [r, g, b] = [1, 3, 5].map(at => parseInt(value.slice(at, at + 2), 16) / 255);
    const max = Math.max(r, g, b);
    const delta = max - Math.min(r, g, b);
    const saturation = delta / (max || 1);
    if (saturation < 0.12) return 'grey';
    let hue = 0;
    if (max === r) hue = ((g - b) / delta + 6) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;
    // The slate ramp the High Contrast borders use is faintly blue, and reads grey.
    if (hue >= 200 && hue < 240 && saturation < 0.3) return 'grey';
    if (hue < 14 || hue >= 340) return 'red';
    if (hue < 28) return 'orange';
    if (hue < 47) return 'amber';
    if (hue < 65) return 'yellow';
    if (hue < 160) return 'green';
    if (hue < 180) return 'teal';
    if (hue < 200) return 'cyan';
    if (hue < 240) return 'blue';
    if (hue >= 240 && hue < 290) return 'violet';
    return `unnamed hue ${Math.round(hue)}`;
  };

  const contrast = (one: string, two: string) => {
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255)
        .map(value => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [high, low] = [luminance(one), luminance(two)].sort((a, b) => b - a);
    return (high + 0.05) / (low + 0.05);
  };
  const SOLID_CHIPS = ['--danger-color', '--status-success-strong', '--accent-hover'];

  test.each(['relay-dark', 'relay-light', 'high-contrast'])('in %s, the on-fill ink reaches 4.5:1 on each solid priority chip and primary ink reaches 4.5:1 on priority-low', theme => {
    const block = values(theme);
    for (const fill of SOLID_CHIPS) {
      const ratio = contrast(resolveToken(block, '--text-on-fill') as string, resolveToken(block, fill) as string);
      expect(ratio, `${fill} in ${theme}`).toBeGreaterThanOrEqual(4.5);
    }
    const lowRatio = contrast(resolveToken(block, '--text-primary') as string, resolveToken(block, '--bg-chip-neutral') as string);
    expect(lowRatio, `--bg-chip-neutral in ${theme}`).toBeGreaterThanOrEqual(4.5);
  });

  test('MUTANT: the ink the chip used to be forced to does not reach 4.5:1, so the check can fail', () => {
    const block = values('relay-dark');
    expect(contrast(resolveToken(block, '--text-primary') as string, resolveToken(block, '--status-success-strong') as string)).toBeLessThan(4.5);
  });

  test.each(['relay-dark', 'relay-light', 'high-contrast'])('in %s, every colour word names what the token resolves to', theme => {
    const block = values(theme);
    for (const [name, word] of Object.entries(COLOUR_WORD)) {
      const value = resolveToken(block, name);
      expect(value, `${name} is not defined in ${theme}`).toBeDefined();
      expect(`${name} ${wordOf(value as string)}`).toBe(`${name} ${word}`);
    }
  });

  test('each entry\'s look names every colour its ink declares', () => {
    // These two rows describe a treatment any colour can take; their words say so.
    const example = new Set(['badge-status', 'unrouted']);
    for (const entry of MAP_LEGEND.flatMap(section => section.entries)) {
      if (example.has(entry.id)) continue;
      for (const ink of inksOf(entry)) {
        for (const value of Object.values(ink.ink)) {
          for (const match of value.matchAll(/var\((--[\w-]+)/g)) {
            const word = COLOUR_WORD[match[1] as keyof typeof COLOUR_WORD];
            if (word) expect(entry.look.toLowerCase(), `${entry.id} declares ${match[1]}`).toContain(word);
          }
        }
      }
    }
  });

  test('each line\'s look names the colour and dash it declares', () => {
    for (const section of MAP_LEGEND) {
      for (const entry of section.entries) {
        const stroke = /^var\((--[\w-]+)\)$/.exec(entry.ink.stroke ?? '')?.[1] as keyof typeof COLOUR_WORD | undefined;
        if (entry.swatch.form !== 'line' || !stroke) continue;
        expect(entry.look).toContain(COLOUR_WORD[stroke]);
        expect(entry.look).toContain(DASH_WORD[entry.ink['stroke-dasharray'] as keyof typeof DASH_WORD]);
      }
    }
  });
});

describe('the words a reader meets', () => {
  const words = MAP_LEGEND.flatMap(section => section.entries)
    .map(entry => `${entry.look} ${entry.meaning}`);

  test('internal terms stay out of them', () => {
    for (const row of words) {
      expect(row).not.toMatch(/\bground\b|\brouter\b|selected chain|temporary dash|is in In |in Stuck/);
    }
  });

  test('the letter sentence is said once', () => {
    expect(words.filter(row => row.includes('names the priority'))).toHaveLength(1);
  });

  test('ml1: pulsing descriptions note reduced motion, rolled-up lines note thickness, and counters note icons', () => {
    const joined = words.join('\n');
    expect(joined).toContain('reduced motion');
    expect(joined).toContain('thicker lines carry more links');
    expect(joined).toContain('checkmark icon');
    expect(joined).toContain('play icon');
    expect(joined).toContain('alert icon');
    expect(joined).toContain('clock icon');
  });
});

describe('the dialog', () => {
  afterEach(cleanup);

  test('an opening line says how to read it', () => {
    render(<MapLegend onClose={() => {}} />);
    expect(screen.getByText(MAP_LEGEND_INTRO)).toBeInTheDocument();
  });

  test('every entry carries text and a swatch drawn with the Map\'s classes', () => {
    render(<MapLegend onClose={() => {}} />);
    const entries = MAP_LEGEND.flatMap(section => section.entries);
    expect(new Set(entries.map(entry => entry.id)).size).toBe(entries.length);
    for (const entry of entries) {
      const row = document.querySelector<HTMLElement>(`[data-legend-entry="${entry.id}"]`);
      expect(row, entry.id).not.toBeNull();
      expect(within(row as HTMLElement).getByText(entry.look)).toBeInTheDocument();
      expect(within(row as HTMLElement).getByText(entry.meaning)).toBeInTheDocument();
      expect(entry.look.length + entry.meaning.length).toBeGreaterThan(10);
      const painted = (row as HTMLElement).querySelector(entry.swatch.className.split(' ').map(name => `.${name}`).join(''));
      expect(painted, `${entry.id} is not drawn with its classes`).not.toBeNull();
      for (const [name, value] of Object.entries(entry.swatch.attrs ?? {})) {
        expect(painted).toHaveAttribute(name, value);
      }
    }
    // The drawing's own `.task-card .priority-high` needs its host to paint.
    expect(document.querySelector('.task-card .priority-high')).not.toBeNull();
    expect(document.querySelector('.map-report-pill .map-report-group--many')).not.toBeNull();
    expect(document.querySelector('[data-legend-entry] .map-legend-swatch')).toHaveAttribute('aria-hidden', 'true');
  });

  test('it is a named modal dialog with no axe violations', async () => {
    render(<MapLegend onClose={() => {}} />);
    expect(screen.getByRole('dialog', { name: 'Map legend' })).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('button', { name: 'Close map legend' })).toBeInTheDocument();
    const results = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map(violation => violation.id)).toEqual([]);
  });

  test('Escape, the close button and the scrim close it; a press inside does not', () => {
    const onClose = vi.fn();
    render(<MapLegend onClose={onClose} />);
    fireEvent.click(screen.getByText('Connections'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close map legend' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(document.querySelector('.modal-overlay') as Element);
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

describe('the Map\'s button', () => {
  const graph: MapGraphResponse = { nodes: [], edges: [], phases: [], reports: [] } as unknown as MapGraphResponse;

  beforeEach(() => {
    vi.mocked(fetchMapGraph).mockResolvedValue(graph);
    // jsdom has no layout; useFocusTrap skips what has no offsetParent.
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function offsetParent(this: HTMLElement) {
      return this.parentElement;
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  const openMap = () => render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider>
        <MemoryRouter>
          <MapView query={{} as never} onOpenTask={() => {}} />
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );

  test('it is named, opens the dialog with focus inside, and Escape returns focus to it', async () => {
    openMap();
    const button = await screen.findByRole('button', { name: 'Legend' });
    expect(button).toHaveAttribute('aria-haspopup', 'dialog');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('dialog', { name: 'Map legend' })).toBeNull();
    button.focus();
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: 'Map legend' });
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Map legend' })).toBeNull());
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('To Do vs Archived non-color distinction (da3419ee line 84)', () => {
  test('archived tiles declare border-style: dashed across both far shape and close card rules while todo stays solid', () => {
    const mapCss = ALL_SHEETS[MAP];
    const cardCss = ALL_SHEETS[CARD];
    expect(mapCss).toMatch(/\.map-tile--shape\[data-status="archived"\]\s*\{[^}]*border-style:\s*dashed;/s);
    expect(cardCss).toMatch(/\.task-card--map-tile\[data-status="archived"\],\s*\.task-card--map-detail\[data-status="archived"\]\s*\{[^}]*border-style:\s*dashed;/s);
    expect(mapCss).not.toMatch(/\.map-tile--shape\[data-status="todo"\]\s*\{[^}]*border-style:\s*dashed/s);
    expect(cardCss).not.toMatch(/\.task-card--map-tile\[data-status="todo"\][^{]*\{[^}]*border-style:\s*dashed/s);

    const mutant = edited(MAP, 'border-style: dashed;', 'border-style: solid;');
    expect(audit(mutant).join('\n')).toMatch(/tile-archived: .* border-style is solid/);
  });
});

describe('Brief teal glow swatch resting glow (da3419ee line 83 / 2085123)', () => {
  test('map-legend-swatch .map-tile--pulsed declares steady border-color and box-shadow halo', () => {
    const mapCss = ALL_SHEETS[MAP];
    expect(mapCss).toMatch(/\.map-legend-swatch\s+\.map-tile--pulsed\s*\{[^}]*border-color:\s*var\(--accent-color\);[^}]*box-shadow:\s*0\s+0\s+0\s+4px\s+var\(--accent-soft\);/s);
  });
});
