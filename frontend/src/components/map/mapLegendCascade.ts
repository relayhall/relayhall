/**
 * A small CSS cascade, for MapLegend.test.tsx only: nothing in the bundle imports
 * this file. It answers one question: with these stylesheets, what does this
 * element on the Map declare for this property?
 *
 * It models importance, specificity (including :is, :where and :not), source order
 * within a sheet, descendant chains and the shorthand groups of the properties the
 * legend talks about. Hover, focus and the like do not count as the resting state.
 * Rules inside @media, @supports, @container or @layer are kept apart as
 * conditional. It models no computed values and no inheritance.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import type { MapLegendElement, MapLegendEntry, MapLegendInk, MapLegendSection } from './mapLegend';

export interface Declaration { property: string; value: string; important: boolean }
interface Compound {
  tag: string | null;
  classes: string[];
  attrs: Array<[string, string | null]>;
  is: Selector[][];
  not: Selector[];
  /** Holds only in a state the resting drawing is not in, or on a pseudo-element. */
  never: boolean;
  root: boolean;
  specificity: number[];
}
type Selector = Compound[];
export interface Rule {
  sheet: string;
  order: number;
  selector: string;
  /** The at-rule it sits in, or '' when it always applies. */
  at: string;
  parsed: Selector;
  specificity: number[];
  declarations: Declaration[];
}
export interface El { tag?: string; classes: string[]; attrs?: Readonly<Record<string, string>> }

const STATE = /^(hover|focus|focus-visible|focus-within|active|visited|checked|disabled|target|indeterminate|placeholder-shown|invalid|fullscreen)$/;

const closing = (text: string, open: number): number => {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    if (text[at] === '(') depth += 1;
    if (text[at] === ')' && --depth === 0) return at;
  }
  return text.length - 1;
};

export const splitTop = (text: string, separator = ','): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const character of text) {
    if (character === '(' || character === '[') depth += 1;
    if (character === ')' || character === ']') depth -= 1;
    if (character === separator && depth === 0) {
      parts.push(current);
      current = '';
    } else current += character;
  }
  return [...parts, current];
};

const addSpecificity = (a: number[], b: number[]) => a.map((value, index) => value + b[index]);
const biggest = (list: number[][]) => list.reduce(
  (best, next) => (compareSpecificity(next, best) > 0 ? next : best), [0, 0, 0]);
export const compareSpecificity = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const selectorSpecificity = (selector: Selector) =>
  selector.reduce((sum, compound) => addSpecificity(sum, compound.specificity), [0, 0, 0]);

const parseCompound = (text: string): Compound => {
  const compound: Compound = { tag: null, classes: [], attrs: [], is: [], not: [], never: false, root: false, specificity: [0, 0, 0] };
  let at = 0;
  const name = () => {
    const match = /^[\w-]+/.exec(text.slice(at));
    at += match ? match[0].length : 1;
    return match ? match[0] : '';
  };
  while (at < text.length) {
    const character = text[at];
    if (character === '.') {
      at += 1;
      compound.classes.push(name());
      compound.specificity[1] += 1;
    } else if (character === '#') {
      at += 1;
      name();
      compound.specificity[0] += 1;
    } else if (character === '[') {
      const end = text.indexOf(']', at);
      const match = /^([\w-]+)(?:[~|^$*]?=["']?([^"'\]]*)["']?)?/.exec(text.slice(at + 1, end));
      compound.attrs.push([match?.[1] ?? '', match?.[2] ?? null]);
      compound.specificity[1] += 1;
      at = end + 1;
    } else if (character === ':') {
      const element = text[at + 1] === ':';
      at += element ? 2 : 1;
      const pseudo = name();
      let argument = '';
      if (text[at] === '(') {
        const end = closing(text, at);
        argument = text.slice(at + 1, end);
        at = end + 1;
      }
      if (element) {
        compound.never = true;
        compound.specificity[2] += 1;
      } else if (pseudo === 'is' || pseudo === 'where' || pseudo === 'not') {
        const list = splitTop(argument).map(parseSelector);
        if (pseudo === 'not') compound.not.push(...list);
        else compound.is.push(list);
        if (pseudo !== 'where') {
          compound.specificity = addSpecificity(compound.specificity, biggest(list.map(selectorSpecificity)));
        }
      } else {
        if (STATE.test(pseudo)) compound.never = true;
        if (pseudo === 'root') compound.root = true;
        compound.specificity[1] += 1;
      }
    } else if (character === '*') {
      at += 1;
    } else {
      const tag = name();
      if (tag) {
        compound.tag = tag.toLowerCase();
        compound.specificity[2] += 1;
      }
    }
  }
  return compound;
};

function parseSelector(text: string): Selector {
  const tokens: string[] = [];
  let depth = 0;
  let current = '';
  for (const character of text.trim()) {
    if (character === '(' || character === '[') depth += 1;
    if (character === ')' || character === ']') depth -= 1;
    // A child or sibling step is read as a descendant step: it can only match
    // MORE than the browser would, which is the safe side for a guard.
    if (depth === 0 && /[\s>+~]/.test(character)) {
      if (current) tokens.push(current);
      current = '';
    } else current += character;
  }
  if (current) tokens.push(current);
  return tokens.map(parseCompound);
}

const skipBlock = (source: string, open: number): number => {
  let depth = 0;
  for (let at = open; at < source.length; at += 1) {
    if (source[at] === '{') depth += 1;
    if (source[at] === '}' && --depth === 0) return at + 1;
  }
  return source.length;
};

const parseDeclarations = (body: string): Declaration[] => {
  const out: Declaration[] = [];
  for (const part of splitTop(body, ';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const raw = part.slice(colon + 1).replace(/\s+/g, ' ').trim();
    const important = /!\s*important\s*$/.test(raw);
    out.push({
      property: part.slice(0, colon).trim().toLowerCase(),
      value: raw.replace(/\s*!\s*important\s*$/, ''),
      important,
    });
  }
  return out;
};

/** Every style rule in a stylesheet's text, at-rules kept apart. */
export const parseSheet = (text: string, sheet: string): Rule[] => {
  const source = text.replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: Rule[] = [];
  let order = 0;
  const walk = (from: number, to: number, at: string) => {
    let cursor = from;
    while (cursor < to) {
      const open = source.indexOf('{', cursor);
      const semicolon = source.indexOf(';', cursor);
      if (open < 0 || open >= to) return;
      if (semicolon >= 0 && semicolon < open && source.slice(cursor, semicolon).trim().startsWith('@')) {
        cursor = semicolon + 1;
        continue;
      }
      const prelude = source.slice(cursor, open).replace(/\s+/g, ' ').trim();
      const end = skipBlock(source, open);
      if (prelude.startsWith('@')) {
        if (/^@(media|supports|container|layer)\b/.test(prelude)) {
          walk(open + 1, end - 1, at ? `${at} ${prelude}` : prelude);
        }
      } else if (prelude) {
        const declarations = parseDeclarations(source.slice(open + 1, end - 1));
        order += 1;
        for (const raw of splitTop(prelude)) {
          const selector = raw.replace(/\s+/g, ' ').trim();
          if (!selector) continue;
          const parsed = parseSelector(selector);
          rules.push({ sheet, order, selector, at, parsed, specificity: selectorSpecificity(parsed), declarations });
        }
      }
      cursor = end;
    }
  };
  walk(0, source.length, '');
  return rules;
};

/** Every stylesheet under a folder: the set the bundle can draw from. */
export const readSheets = (root: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const visit = (folder: string) => {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) visit(path);
      else if (name.endsWith('.css')) out[relative(root, path).replace(/\\/g, '/')] = readFileSync(path, 'utf-8');
    }
  };
  visit(root);
  return out;
};

const matchesCompound = (compound: Compound, element: El, chain: readonly El[]): boolean => {
  if (compound.never) return false;
  if (compound.root && element.tag !== 'html') return false;
  if (compound.tag && (element.tag ?? 'span') !== compound.tag) return false;
  if (!compound.classes.every(name => element.classes.includes(name))) return false;
  const attrs = element.attrs ?? {};
  if (!compound.attrs.every(([name, value]) => name in attrs && (value === null || attrs[name] === value))) return false;
  if (compound.not.some(selector => matchesSelector(selector, element, chain))) return false;
  return compound.is.every(list => list.some(selector => matchesSelector(selector, element, chain)));
};

/** The last step on the element; the steps before it, in order, somewhere above it. */
export function matchesSelector(selector: Selector, element: El, chain: readonly El[]): boolean {
  if (selector.length === 0) return false;
  if (!matchesCompound(selector[selector.length - 1], element, chain)) return false;
  let step = selector.length - 2;
  for (let at = chain.length - 1; at >= 0 && step >= 0; at -= 1) {
    if (matchesCompound(selector[step], chain[at], chain.slice(0, at))) step -= 1;
  }
  return step < 0;
}

/** The properties that decide each thing the legend's words can claim. */
export const PROPERTY_GROUP: Readonly<Record<string, readonly string[]>> = {
  stroke: ['stroke'],
  'stroke-dasharray': ['stroke-dasharray'],
  'stroke-width': ['stroke-width'],
  fill: ['fill'],
  color: ['color'],
  background: ['background', 'background-color', 'background-image'],
  'border-color': ['border', 'border-color', 'border-top', 'border-right', 'border-bottom', 'border-left',
    'border-block', 'border-inline', 'border-block-start', 'border-block-end', 'border-inline-start', 'border-inline-end',
    'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'border-block-color', 'border-inline-color'],
  'border-style': ['border', 'border-style', 'border-top', 'border-right', 'border-bottom', 'border-left',
    'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style'],
  outline: ['outline', 'outline-color'],
  opacity: ['opacity'],
  animation: ['animation', 'animation-name'],
};

/** Every property that puts colour or line style on the Map, for the census. */
export const PAINT = new Set([
  ...Object.values(PROPERTY_GROUP).flat(),
  'stroke-opacity', 'fill-opacity', 'box-shadow', 'filter', 'outline-style', 'outline-width',
]);

/** The part of a declaration the claim is about: a shorthand's colour or style. */
export const claimOf = (claim: string, declaration: Declaration): string => {
  if (claim === declaration.property) return declaration.value;
  if (claim === 'border-color' && !declaration.property.endsWith('-color')) {
    return /(var\([^)]+\)|#[0-9a-fA-F]+|rgba?\([^)]*\)|transparent|currentcolor)/i.exec(declaration.value)?.[0]
      ?? `no colour in ${declaration.value}`;
  }
  if (claim === 'border-style' && !declaration.property.endsWith('-style')) {
    return /\b(none|solid|dashed|dotted|double)\b/.exec(declaration.value)?.[0] ?? `no style in ${declaration.value}`;
  }
  return declaration.value;
};

export interface Hit { rule: Rule; declaration: Declaration }

const outranks = (a: Hit, b: Hit): number => {
  if (a.declaration.important !== b.declaration.important) return a.declaration.important ? 1 : -1;
  return compareSpecificity(a.rule.specificity, b.rule.specificity);
};

/**
 * What applies at rest, plus what may decide it instead.
 *
 * `ties` are rules from OTHER sheets of equal rank declaring something else: which
 * wins depends on the order the bundle loads them, which this file cannot know.
 * `conditional` are at-rule rules at least as strong as the winner, declaring
 * something else.
 */
export const resolveClaim = (
  rules: readonly Rule[], element: El, chain: readonly El[], claim: string,
): { winner: Hit | null; ties: Hit[]; conditional: Hit[] } => {
  const group = PROPERTY_GROUP[claim];
  const hits: Hit[] = [];
  const conditionalHits: Hit[] = [];
  for (const rule of rules) {
    const declared = rule.declarations.filter(declaration => group.includes(declaration.property));
    if (declared.length === 0 || !matchesSelector(rule.parsed, element, chain)) continue;
    for (const declaration of declared) (rule.at ? conditionalHits : hits).push({ rule, declaration });
  }
  let winner: Hit | null = null;
  for (const hit of hits) {
    if (!winner) { winner = hit; continue; }
    const rank = outranks(hit, winner);
    if (rank > 0 || (rank === 0 && hit.rule.sheet === winner.rule.sheet && hit.rule.order >= winner.rule.order)) winner = hit;
  }
  const value = winner ? claimOf(claim, winner.declaration) : undefined;
  const ties = winner ? hits.filter(hit => hit.rule.sheet !== winner.rule.sheet
    && outranks(hit, winner) === 0 && claimOf(claim, hit.declaration) !== value) : [];
  const conditional = conditionalHits.filter(hit => claimOf(claim, hit.declaration) !== value
    && (!winner || outranks(hit, winner) >= 0));
  return { winner, ties, conditional };
};

// ---------------------------------------------------------------------------
// The audit: this cascade against the legend's table.
// ---------------------------------------------------------------------------

const THEMES = ['relay-dark', 'relay-light', 'high-contrast'] as const;

const page = (theme: string): El[] => [
  { tag: 'html', classes: [], attrs: { 'data-theme': theme } },
  { tag: 'body', classes: [] },
  { tag: 'div', classes: [] },
];
const onPlane = (organization: string): El[] => [
  { tag: 'section', classes: ['map-view'] },
  { tag: 'div', classes: ['map-canvas'], attrs: { role: 'application' } },
  { tag: 'div', classes: ['map-plane', organization], attrs: { 'data-plane-lod': 'close' } },
];
const IN_LEGEND: El[] = [
  { tag: 'div', classes: ['modal-overlay'] },
  { tag: 'div', classes: ['map-legend'], attrs: { role: 'dialog' } },
  { tag: 'div', classes: ['map-legend-body'] },
  { tag: 'span', classes: ['map-legend-swatch'] },
];

const SVG_INK = /(^| )(map-edge|map-project-ground|map-phase-ground|map-organic-region)( |$)/;

const elementOf = (ink: MapLegendElement, surface: 'plane' | 'legend'): { element: El; above: El[] } => {
  const classes = ink.className.split(' ').filter(Boolean);
  const above: El[] = [];
  const svg = SVG_INK.test(ink.className);
  if (surface === 'plane') {
    if (svg) above.push({ tag: 'svg', classes: ['map-edges'] }, { tag: 'g', classes: [] });
    // On the Map a far tile also carries .map-tile, and a card stands in a tile.
    else if (classes.includes('map-tile--shape')) classes.push('map-tile');
    else if (classes.some(name => name.startsWith('task-card'))) above.push({ tag: 'div', classes: ['map-tile', 'map-tile--close'] });
  } else if (svg) above.push({ tag: 'svg', classes: ['map-legend-svg'] });
  if (ink.within) above.push({ tag: 'span', classes: ink.within.split(' ') });
  const tag = classes.includes('map-edge') ? 'path'
    : classes.some(name => name.endsWith('-ground')) ? 'rect'
      : classes.includes('map-organic-region') ? 'g' : 'span';
  return { element: { tag, classes, attrs: ink.attrs }, above };
};

/** Rules whose colours or line styles carry meaning on the Map. */
export const FAMILY = /\.map-edge|\.map-tile|\.map-link-ring|\.map-container|\.map-(project|phase)-ground|\.map-project-territory|\.map-hull|\.map-organic|\.map-band(?![\w-])|\.map-aggregate(--|(?![\w-]))|\.map-report-(pill|group(?![\w-])|group--|area(?![\w-]))|\.map-lane-(counter|ring)|\.map-aggregate-ring|\.task-card-map-(status|agent|progress)|\.task-card--map-(tile|detail)|\.task-card-priority-compact|\.priority-(?!dot)/;

/** Where a colour token may be given its value. */
const THEME_BLOCK = /^(:root|html:not\(\[data-theme\]\)|\[data-theme="[\w-]+"\])$/;
const TOKEN_SHEET = 'styles/variables.css';

const keyOf = (rule: Rule) => (rule.at ? `${rule.at} | ${rule.selector}` : rule.selector);

const paintOf = (rule: Rule) => rule.declarations
  .filter(declaration => PAINT.has(declaration.property))
  .map(declaration => `${declaration.property}: ${declaration.value}${declaration.important ? ' !important' : ''}`)
  .join('; ');

const parseCache = new Map<string, Rule[]>();
const parseCached = (name: string, text: string) => {
  const key = `${name}\0${text}`;
  let rules = parseCache.get(key);
  if (!rules) {
    rules = parseSheet(text, name);
    parseCache.set(key, rules);
  }
  return rules;
};

export const inksOf = (entry: MapLegendEntry): MapLegendInk[] => [
  { className: entry.swatch.className, attrs: entry.swatch.attrs, within: entry.swatch.within, ink: entry.ink },
  ...(entry.also ?? []),
];

const PRIORITIES = ['urgent', 'high', 'normal', 'low', 'someday'];
const DENSITIES = ['map-tile', 'map-detail'];

/**
 * A task card on the Map carries its priority class ON the card, so a rule for that
 * class reaches the card's own ground. Every status row must hold for every
 * priority, on the real class list.
 */
const realCards = (entry: MapLegendEntry): MapLegendInk[] => {
  const status = entry.swatch.attrs?.['data-status'];
  if (!status || !entry.id.startsWith('tile-')) return [];
  return DENSITIES.flatMap(density => PRIORITIES.map(priority => ({
    className: `task-card task-card-compact task-card--${density} priority-${priority}`,
    attrs: { 'data-status': status },
    ink: entry.ink,
  })));
};

/** What is wrong between these stylesheets and this legend; empty when it is true. */
export const auditMapLegend = (
  sheets: Readonly<Record<string, string>>,
  sections: readonly MapLegendSection[],
  notExplained: Readonly<Record<string, { paint: string }>>,
): string[] => {
  const all = Object.entries(sheets).flatMap(([name, text]) => parseCached(name, text));
  const byClaim = Object.fromEntries(Object.entries(PROPERTY_GROUP).map(([claim, group]) => [
    claim, all.filter(rule => rule.declarations.some(declaration => group.includes(declaration.property))),
  ]));
  const problems = new Set<string>();
  const used = new Set<string>();

  const check = (id: string, ink: MapLegendInk, surface: 'plane' | 'legend', chain: El[]) => {
    const { element, above } = elementOf(ink, surface);
    const fullChain = [...chain, ...above];
    for (const [claim, expected] of Object.entries(ink.ink)) {
      const { winner, ties, conditional } = resolveClaim(byClaim[claim] ?? [], element, fullChain, claim);
      const actual = winner ? claimOf(claim, winner.declaration) : undefined;
      if (winner) used.add(keyOf(winner.rule));
      const name = `${id}: ${ink.className}`;
      if (actual !== expected) {
        problems.add(`${name} ${claim} is ${actual} from ${winner?.rule.sheet} ${winner?.rule.selector}, its words rest on ${expected}`);
      }
      for (const tie of ties) {
        problems.add(`${name} ${claim} depends on load order: ${tie.rule.sheet} ${tie.rule.selector} ties at ${claimOf(claim, tie.declaration)}`);
      }
      for (const hit of conditional) {
        if (keyOf(hit.rule) in notExplained) continue;
        problems.add(`${name} ${claim} is repainted by ${keyOf(hit.rule)} to ${claimOf(claim, hit.declaration)}`);
      }
    }
  };

  for (const theme of THEMES) {
    const planes = ['map-plane--rectangular', 'map-plane--branched'].map(org => [...page(theme), ...onPlane(org)]);
    const legend = [...page(theme), ...IN_LEGEND];
    for (const section of sections) {
      for (const entry of section.entries) {
        for (const chain of planes) {
          for (const ink of [...inksOf(entry), ...realCards(entry)]) check(entry.id, ink, 'plane', chain);
        }
        check(entry.id, { className: entry.swatch.className, attrs: entry.swatch.attrs, within: entry.swatch.within, ink: entry.ink }, 'legend', legend);
      }
    }
  }

  // A token given another value away from the theme blocks repaints everything
  // that reads it, without any rule here changing.
  const tokens = new Set((parseCached(TOKEN_SHEET, sheets[TOKEN_SHEET] ?? ''))
    .flatMap(rule => rule.declarations.map(declaration => declaration.property))
    .filter(property => property.startsWith('--')));
  for (const rule of all) {
    const redefined = rule.declarations.filter(declaration => tokens.has(declaration.property));
    if (redefined.length === 0) continue;
    if (rule.sheet === TOKEN_SHEET && !rule.at && THEME_BLOCK.test(rule.selector)) continue;
    if (keyOf(rule) in notExplained) continue;
    problems.add(`token ${redefined.map(declaration => declaration.property).join(', ')} is redefined by ${rule.sheet} ${keyOf(rule)}`);
  }

  // Every painting rule in the Map's families has an entry, or a stated reason
  // that still describes what it paints.
  const excused = new Map<string, string[]>();
  for (const rule of all) {
    if (!FAMILY.test(rule.selector) || !paintOf(rule)) continue;
    const key = keyOf(rule);
    if (key in notExplained) {
      excused.set(key, [...(excused.get(key) ?? []), paintOf(rule)]);
    } else if (!used.has(key)) {
      problems.add(`no legend entry explains ${key}`);
    }
  }
  for (const [key, { paint }] of Object.entries(notExplained)) {
    const found = excused.get(key)?.join(' | ') ?? '';
    if (!all.some(rule => keyOf(rule) === key)) problems.add(`stale exclusion: ${key}`);
    else if (found !== paint) problems.add(`exclusion changed: ${key} now paints ${found}`);
  }
  return [...problems];
};

/** The painting rules with their values, as the exclusion table states them. */
export const paintCensus = (sheets: Readonly<Record<string, string>>): Record<string, string> => {
  const out: Record<string, string[]> = {};
  for (const [name, text] of Object.entries(sheets)) {
    for (const rule of parseCached(name, text)) {
      if (!FAMILY.test(rule.selector) || !paintOf(rule)) continue;
      (out[keyOf(rule)] ??= []).push(paintOf(rule));
    }
  }
  return Object.fromEntries(Object.entries(out).map(([key, list]) => [key, list.join(' | ')]));
};

/** Colour or dash written in the drawing code itself, not in a stylesheet. */
export const inlinePaint = (source: string): string[] => {
  const found: string[] = [];
  for (const match of source.matchAll(/\b(stroke|fill|strokeDasharray|strokeOpacity|fillOpacity)=(\{[^}]*\}|"[^"]*")/g)) found.push(match[0]);
  for (const match of source.matchAll(/\b(stroke|fill|background|backgroundColor|borderColor|border|color|outline|outlineColor|boxShadow):\s*['"`{][^,}\n]*/g)) found.push(match[0]);
  for (const match of source.matchAll(/style\.(stroke|fill|background|backgroundColor|borderColor|color|outline)\b|setProperty\([^)]*\)/g)) found.push(match[0]);
  return found;
};

/**
 * Painting rules the legend deliberately leaves out: each with its reason and what
 * it paints today, so a changed value here goes red rather than passing under an
 * old reason.
 */
export const MAP_LEGEND_NOT_EXPLAINED: Readonly<Record<string, { why: string; paint: string }>> = {
  '.map-aggregate': {
    why: 'never drawn: every organization is the continuous plane, so the older altitude drawing does not render',
    paint: 'background: var(--bg-elevated); border: 1px solid var(--border-default)',
  },
  '.map-aggregate--dimmed': {
    why: 'never drawn: every organization is the continuous plane, so the older altitude drawing does not render',
    paint: 'opacity: 0.13',
  },
  '.map-aggregate--lit': {
    why: 'never drawn: every organization is the continuous plane, so the older altitude drawing does not render',
    paint: 'opacity: 1',
  },
  '.map-aggregate--phase': {
    why: 'never drawn: every organization is the continuous plane, so the older altitude drawing does not render',
    paint: 'background: var(--bg-surface); border-color: var(--border-default); border-inline-start: 3px solid var(--status-todo)',
  },
  '.map-aggregate--project': {
    why: 'never drawn: every organization is the continuous plane, so the older altitude drawing does not render',
    paint: 'border-color: var(--border-strong); border-inline-start: 4px solid var(--accent-color); box-shadow: var(--map-preview-shadow)',
  },
  '.map-aggregate--selected': {
    why: 'never drawn: every organization is the continuous plane, so the older altitude drawing does not render',
    paint: 'border-color: var(--accent-color)',
  },
  '.map-aggregate--stuck': {
    why: 'never drawn: every organization is the continuous plane, so the older altitude drawing does not render',
    paint: 'border-color: var(--status-danger)',
  },
  '.map-band': {
    why: 'old band frame: never drawn on the continuous plane',
    paint: 'background: var(--bg-surface); border: 1px solid var(--border-subtle)',
  },
  '.map-container': {
    why: 'card layer: transparent on the plane; the SVG area in the legend paints this state',
    paint: 'border: 1px solid var(--border-default); background: var(--bg-elevated) | background: transparent',
  },
  '.map-container--archived': {
    why: 'card layer: transparent on the plane; the SVG area in the legend paints this state',
    paint: 'border-color: var(--status-archived); background: var(--status-archived-soft)',
  },
  '.map-container--stuck .map-container-card--phase': {
    why: 'same meaning as the stuck region row, on its label plate',
    paint: 'border-color: var(--status-danger)',
  },
  '.map-container--stuck .map-container-card--project': {
    why: 'same meaning as the stuck region row, on its label plate',
    paint: 'border-color: var(--status-danger)',
  },
  '.map-container-card--phase': {
    why: 'label plate: phase card frame and structural bar; chrome, not a state',
    paint: 'background: var(--bg-surface); border: 1px solid var(--border-default); border-inline-start: 3px solid var(--status-todo); box-shadow: var(--map-header-shadow)',
  },
  '.map-container-card--project': {
    why: 'label plate: project card frame and brand bar; chrome, not a state',
    paint: 'background: var(--bg-elevated); border: 1px solid var(--border-strong); border-inline-start: 4px solid var(--accent-color); box-shadow: var(--map-preview-shadow)',
  },
  '.map-container--complete': {
    why: 'card layer: transparent on the plane; the SVG area in the legend paints this state',
    paint: 'border-color: var(--status-success); background: var(--status-success-soft)',
  },
  '.map-container--lit': {
    why: 'card layer: transparent on the plane; the SVG area in the legend paints this state',
    paint: 'border-color: var(--accent-color)',
  },
  '.map-container--project': {
    why: 'card layer: transparent on the plane; the SVG area in the legend paints this state',
    paint: 'border-color: var(--border-strong)',
  },
  '.map-container--selected': {
    why: 'card layer: transparent on the plane; the SVG area in the legend paints this state',
    paint: 'border-color: var(--accent-color)',
  },
  '.map-container--stuck': {
    why: 'card layer: transparent on the plane; the SVG area in the legend paints this state',
    paint: 'border-color: var(--status-danger); background: var(--status-danger-soft)',
  },
  '.map-edge--aggregate.map-edge--dependency.map-edge--neutral': {
    why: 'never drawn: every organization is the continuous plane, so the older altitude drawing does not render',
    paint: 'stroke: var(--status-todo)',
  },
  '.map-edge--dimmed': {
    why: 'same meaning as the faded row, which binds the compound rule',
    paint: 'opacity: 0.05',
  },
  '.map-edge--hovered': {
    why: 'width and halo: the hover rule the highlighted row names outranks it on task lines',
    paint: 'stroke-width: 4; filter: drop-shadow(0 0 3px var(--bg-surface))',
  },
  '.map-edge--lit': {
    why: 'width only: same meaning as the highlighted line',
    paint: 'stroke-width: 3',
  },
  '.map-edge.map-edge--lit': {
    why: 'width only: same meaning as the highlighted line',
    paint: 'stroke-width: 3; opacity: 1',
  },
  '.map-hull': {
    why: 'phase area in the Radial layout: same meaning as the phase row',
    paint: 'fill: var(--bg-surface); stroke: var(--border-subtle); stroke-width: 1',
  },
  '.map-hull--morph': {
    why: 'momentary: shown only while a layout travels',
    paint: 'fill: var(--bg-surface); stroke: var(--border-subtle); stroke-width: 1',
  },
  '.map-lane-counter': {
    why: 'a plain count: the words beside it say what it counts',
    paint: 'color: var(--text-tertiary)',
  },

  '.map-organic-region': {
    why: 'the same meaning as a project or phase row, in the Organic layout\'s shape',
    paint: 'fill: var(--bg-surface); stroke: var(--border-strong)',
  },
  '.map-organic-region .map-hull': {
    why: 'the same meaning as a project or phase row, in the Organic layout\'s shape',
    paint: 'fill: inherit; stroke: inherit | fill: var(--bg-elevated); stroke: var(--border-default) | stroke-width: 1px',
  },
  '.map-organic-region .map-hull.map-container--complete': {
    why: 'the same meaning as a project or phase row, in the Organic layout\'s shape',
    paint: 'fill: var(--status-success-soft); stroke: var(--status-success)',
  },
  '.map-organic-region .map-hull.map-container--archived': {
    why: 'the same meaning as a project or phase row, in the Organic layout\'s shape',
    paint: 'fill: var(--status-archived-soft); stroke: var(--status-archived)',
  },
  '.map-organic-region .map-hull.map-container--stuck': {
    why: 'the same meaning as a project or phase row, in the Organic layout\'s shape',
    paint: 'fill: var(--status-danger-soft); stroke: var(--status-danger)',
  },
  '.map-plane--branched .map-container--project': {
    why: 'card layer: transparent on the plane; the SVG area in the legend paints this state',
    paint: 'background: transparent; border-color: transparent',
  },
  '.map-plane--container-morph .map-band': {
    why: 'old band frame: never drawn on the continuous plane',
    paint: 'opacity: 0',
  },
  '.map-plane--container-morph .map-edges': {
    why: 'momentary: shown only while a layout travels',
    paint: 'opacity: 1',
  },
  '.map-plane--container-morph .map-edges path:not(.map-hull)': {
    why: 'momentary: shown only while a layout travels',
    paint: 'opacity: 0',
  },
  '.map-plane--container-morph .map-hull:not(.map-hull--morph)': {
    why: 'momentary: shown only while a layout travels',
    paint: 'opacity: 0',
  },
  '.map-plane--morphing .map-edges': {
    why: 'momentary: shown only while a layout travels',
    paint: 'opacity: 0',
  },
  '.map-plane--morphing .map-edges .map-hull--morph': {
    why: 'momentary: shown only while a layout travels',
    paint: 'opacity: 1',
  },
  '.map-plane--rectangular :is(.map-band-chip, .map-lane-header, .map-container-card)': {
    why: 'label plate: chrome, not a state',
    paint: 'background: color-mix(in srgb, var(--bg-surface) 92%, transparent); border: 1px solid var(--border-default); box-shadow: var(--map-header-shadow)',
  },
  '.map-plane--rectangular :is(.map-band-chip, .map-lane-header, .map-container-card) .map-aggregate-select': {
    why: 'label plate: chrome, not a state',
    paint: 'background: transparent; box-shadow: none',
  },
  '.map-plane--rectangular .map-container--stuck .map-container-card--phase': {
    why: 'same meaning as the stuck region row, on its label plate',
    paint: 'border-color: var(--status-danger)',
  },
  '.map-plane--rectangular .map-container--stuck .map-container-card--project': {
    why: 'same meaning as the stuck region row, on its label plate',
    paint: 'border-color: var(--status-danger)',
  },
  '.map-plane--rectangular :is(.map-band-chip, .map-container-card--phase)': {
    why: 'label plate: phase card frame on the rectangular plane; chrome, not a state',
    paint: 'background: color-mix(in srgb, var(--bg-surface) 92%, transparent); border-color: var(--border-default); border-inline-start: 3px solid var(--status-todo)',
  },
  '.map-plane--rectangular :is(.map-lane-header, .map-container-card--project)': {
    why: 'label plate: project card frame on the rectangular plane; chrome, not a state',
    paint: 'background: color-mix(in srgb, var(--bg-elevated) 95%, transparent); border-color: var(--border-strong); border-inline-start: 4px solid var(--accent-color); box-shadow: var(--map-preview-shadow)',
  },
  '.map-plane[data-plane-lod] .map-container': {
    why: 'the rule that makes the card layer transparent',
    paint: 'background: transparent; border-color: transparent',
  },
  '.map-plane[data-plane-lod] :is(.map-aggregate-lane:not(.map-aggregate-kicker), .map-aggregate-count, .map-lane-counter:not(.map-lane-counter--done):not(.map-lane-counter--live):not(.map-lane-counter--review):not(.map-lane-counter--stuck):not(.map-lane-counter--next))': {
    why: 'keeps plain text legible on a tint: not a state',
    paint: 'color: var(--text-primary)',
  },
  '.map-plane[data-plane-lod] :is(.map-phase-ground, .map-organic-region .map-hull, .map-organic-region--core ellipse)': {
    why: 'keeps a border\'s width steady across zoom: no meaning',
    paint: 'stroke-width: calc(1px * var(--map-plane-inverse-scale))',
  },
  '.map-plane[data-plane-lod] :is(.map-project-ground, .map-project-territory)': {
    why: 'keeps a border\'s width steady across zoom: no meaning',
    paint: 'stroke-width: calc(2px * var(--map-plane-inverse-scale))',
  },
  '.map-project-territory': {
    why: 'the same meaning as a project or phase row, in the Organic layout\'s shape',
    paint: 'fill: inherit; stroke: inherit; stroke-width: 1px | stroke-width: 2px',
  },
  '.map-report-group--many': {
    why: 'owner of the class: the scoped rule the row binds paints it',
    paint: 'border-style: solid',
  },
  '.map-report-pill--dimmed': {
    why: 'same meaning as the faded row',
    paint: 'opacity: 0.13',
  },
  '.map-tile--close': {
    why: 'elevation of a card: no meaning',
    paint: 'box-shadow: var(--shadow-2)',
  },
  '.map-tile--mid': {
    why: 'elevation of a card: no meaning',
    paint: 'box-shadow: var(--shadow-1)',
  },
  '.map-tile--shape': {
    why: 'fallback before a status rule applies: every task status has its own row',
    paint: 'border: 1px solid var(--border-default); background: var(--bg-surface)',
  },
  '.map-tile--shape:focus-visible': {
    why: 'keyboard focus ring: chrome, not a state',
    paint: 'outline: 2px solid var(--focus-ring-color)',
  },
  '.map-tile:focus-visible': {
    why: 'keyboard focus ring: chrome, not a state',
    paint: 'outline: calc(2px * var(--map-plane-inverse-scale, 1)) solid var(--map-hover-ink); box-shadow: 0 0 12px var(--map-hover-glow)',
  },
  '.map-tile:hover': {
    why: 'same ink as the highlighted tile row',
    paint: 'outline: calc(2px * var(--map-plane-inverse-scale, 1)) solid var(--map-hover-ink); box-shadow: 0 0 12px var(--map-hover-glow)',
  },
  '.priority-critical': {
    why: 'the Project detail page\'s words: no task has this priority',
    paint: 'background: var(--status-danger-soft) !important; color: var(--text-error) !important',
  },
  '.priority-medium': {
    why: 'the Project detail page\'s words: no task has this priority',
    paint: 'background: var(--status-warning-soft) !important; color: var(--text-warning) !important',
  },
  '.project-detail-page .priority-high': {
    why: 'scoped to the Project detail page: cannot reach the Map',
    paint: 'background: var(--accent-soft) !important; color: var(--text-accent) !important',
  },
  '.project-detail-page .priority-low': {
    why: 'scoped to the Project detail page: cannot reach the Map',
    paint: 'background: var(--overlay-medium) !important; color: var(--text-secondary) !important',
  },
  '.task-card--map-detail': {
    why: 'fallback before a status rule applies: every task status has its own row',
    paint: 'border: 1px solid var(--border-default); background: var(--bg-surface)',
  },
  '.task-card--map-tile': {
    why: 'fallback before a status rule applies: every task status has its own row',
    paint: 'border: 1px solid var(--border-default); background: var(--bg-surface)',
  },
  '@media (prefers-reduced-motion: reduce) | .map-tile--pulsed': {
    why: 'reduced motion stops the movement; the state keeps its colour',
    paint: 'animation: none',
  },
  '@media (prefers-reduced-motion: reduce) | .map-tile-shape-agent': {
    why: 'reduced motion stops the movement; the state keeps its colour',
    paint: 'animation: none',
  },
  '@media (prefers-reduced-motion: reduce) | .map-tile-shape-agent--api-write': {
    why: 'reduced motion stops the movement; Tier-2 api-write keeps its cyan colour',
    paint: 'animation: none',
  },
  '@media (prefers-reduced-motion: reduce) | .map-tile-shape-agent--api-read': {
    why: 'reduced motion stops the shimmer while holding Tier-2 api-read resting opacity',
    paint: 'animation: none; opacity: 0.72',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card--map-detail[data-status="stuck"]': {
    why: 'reduced motion stops the movement; the state keeps its colour',
    paint: 'animation: none',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card--map-tile[data-status="stuck"]': {
    why: 'reduced motion stops the movement; the state keeps its colour',
    paint: 'animation: none',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card-map-agent-dot': {
    why: 'reduced motion stops the movement; the state keeps its colour',
    paint: 'animation: none',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card-map-agent--api-read .task-card-map-agent-dot:not(.task-card-map-agent-dot--hollow)': {
    why: 'reduced motion stops the Tier-2 api-read dot shimmer while keeping its cyan colour',
    paint: 'animation: none',
  },
  '.map-tile--shape::after': {
    why: 'resting outer glow layer for far-zoom shapes: transparent until data-agent-active="true" (badge-agent-far)',
    paint: 'border: clamp(1.5px, calc(2px * var(--map-plane-inverse-scale, 1)), 8px) solid transparent; background: transparent; box-shadow: none; opacity: 0',
  },
  '.map-tile--shape[data-agent-glow="working"]::after': {
    why: 'outer glowing border when an agent is working now, explained by badge-agent-far (::after pseudo-element)',
    paint: 'border-color: var(--status-success); box-shadow: 0 0 clamp(6px, calc(12px * var(--map-plane-inverse-scale, 1)), 42px) var(--status-success-soft), 0 0 clamp(14px, calc(26px * var(--map-plane-inverse-scale, 1)), 88px) color-mix(in srgb, var(--status-success) 42%, transparent); opacity: 1; animation: map-shape-agent-pulse 2.2s var(--ease-in-out) infinite',
  },
  '.map-tile--shape[data-agent-glow="api-write"]::after': {
    why: 'outer breathing cyan halo for Tier-2 api-write on far-zoom shapes (::after pseudo-element, paired with badge-agent-far-api-write)',
    paint: 'border-color: var(--status-info); box-shadow: 0 0 clamp(5px, calc(10px * var(--map-plane-inverse-scale, 1)), 34px) var(--status-info-soft), 0 0 clamp(10px, calc(18px * var(--map-plane-inverse-scale, 1)), 60px) color-mix(in srgb, var(--status-info) 34%, transparent); opacity: 0.92; animation: map-shape-api-write-breathe 2.6s var(--ease-in-out) infinite',
  },
  '.map-tile--shape[data-agent-glow="api-read"]::after': {
    why: 'outer softer ice/cyan shimmer for Tier-2 api-read on far-zoom shapes (::after pseudo-element, paired with badge-agent-far-api-read)',
    paint: 'border-color: color-mix(in srgb, var(--status-info) 68%, transparent); box-shadow: 0 0 clamp(4px, calc(7px * var(--map-plane-inverse-scale, 1)), 22px) var(--status-info-soft); opacity: 0.65; animation: map-shape-api-read-shimmer 3.2s var(--ease-in-out) infinite',
  },
  '@media (prefers-reduced-motion: reduce) | .map-tile--shape[data-agent-glow="working"]::after': {
    why: 'reduced motion stops the pulse while keeping the steady active-agent glow',
    paint: 'animation: none; opacity: 1',
  },
  '@media (prefers-reduced-motion: reduce) | .map-tile--shape[data-agent-glow="api-write"]::after': {
    why: 'reduced motion stops the breathe animation while keeping the Tier-2 api-write glow',
    paint: 'animation: none; opacity: 0.92',
  },
  '@media (prefers-reduced-motion: reduce) | .map-tile--shape[data-agent-glow="api-read"]::after': {
    why: 'reduced motion stops the shimmer while keeping the softer Tier-2 api-read glow',
    paint: 'animation: none; opacity: 0.65',
  },
  '.task-card--map-tile::after': {
    why: 'resting outer glow layer for map tiles: transparent until data-agent-active="true" (badge-agent)',
    paint: 'border: clamp(1.5px, calc(2px * var(--map-plane-inverse-scale, 1)), 8px) solid transparent; background: transparent; box-shadow: none; opacity: 0',
  },
  '.task-card--map-detail::after': {
    why: 'resting outer glow layer for detailed map tiles: transparent until data-agent-active="true" (badge-agent)',
    paint: 'border: clamp(1.5px, calc(2px * var(--map-plane-inverse-scale, 1)), 8px) solid transparent; background: transparent; box-shadow: none; opacity: 0',
  },
  '.task-card--map-tile[data-agent-glow="working"]::after': {
    why: 'outer glowing border when an agent is active on the task (::after pseudo-element, paired with badge-agent)',
    paint: 'border-color: var(--status-success); box-shadow: 0 0 clamp(6px, calc(12px * var(--map-plane-inverse-scale, 1)), 42px) var(--status-success-soft), 0 0 clamp(14px, calc(26px * var(--map-plane-inverse-scale, 1)), 88px) color-mix(in srgb, var(--status-success) 42%, transparent); opacity: 1; animation: task-card-map-agent-glow-pulse 2.2s var(--ease-in-out) infinite',
  },
  '.task-card--map-detail[data-agent-glow="working"]::after': {
    why: 'outer glowing border when an agent is active on the task (::after pseudo-element, paired with badge-agent)',
    paint: 'border-color: var(--status-success); box-shadow: 0 0 clamp(6px, calc(12px * var(--map-plane-inverse-scale, 1)), 42px) var(--status-success-soft), 0 0 clamp(14px, calc(26px * var(--map-plane-inverse-scale, 1)), 88px) color-mix(in srgb, var(--status-success) 42%, transparent); opacity: 1; animation: task-card-map-agent-glow-pulse 2.2s var(--ease-in-out) infinite',
  },
  '.task-card--map-tile[data-agent-glow="api-write"]::after': {
    why: 'outer breathing cyan halo for Tier-2 api-write on map tiles (::after pseudo-element, paired with badge-agent-api-write)',
    paint: 'border-color: var(--status-info); box-shadow: 0 0 clamp(5px, calc(10px * var(--map-plane-inverse-scale, 1)), 34px) var(--status-info-soft), 0 0 clamp(10px, calc(18px * var(--map-plane-inverse-scale, 1)), 60px) color-mix(in srgb, var(--status-info) 34%, transparent); opacity: 0.92; animation: task-card-map-api-write-breathe 2.6s var(--ease-in-out) infinite',
  },
  '.task-card--map-detail[data-agent-glow="api-write"]::after': {
    why: 'outer breathing cyan halo for Tier-2 api-write on detailed map tiles (::after pseudo-element, paired with badge-agent-api-write)',
    paint: 'border-color: var(--status-info); box-shadow: 0 0 clamp(5px, calc(10px * var(--map-plane-inverse-scale, 1)), 34px) var(--status-info-soft), 0 0 clamp(10px, calc(18px * var(--map-plane-inverse-scale, 1)), 60px) color-mix(in srgb, var(--status-info) 34%, transparent); opacity: 0.92; animation: task-card-map-api-write-breathe 2.6s var(--ease-in-out) infinite',
  },
  '.task-card--map-tile[data-agent-glow="api-read"]::after': {
    why: 'outer softer ice/cyan shimmer for Tier-2 api-read on map tiles (::after pseudo-element, paired with badge-agent-api-read)',
    paint: 'border-color: color-mix(in srgb, var(--status-info) 68%, transparent); box-shadow: 0 0 clamp(4px, calc(7px * var(--map-plane-inverse-scale, 1)), 22px) var(--status-info-soft); opacity: 0.65; animation: task-card-map-api-read-shimmer 3.2s var(--ease-in-out) infinite',
  },
  '.task-card--map-detail[data-agent-glow="api-read"]::after': {
    why: 'outer softer ice/cyan shimmer for Tier-2 api-read on detailed map tiles (::after pseudo-element, paired with badge-agent-api-read)',
    paint: 'border-color: color-mix(in srgb, var(--status-info) 68%, transparent); box-shadow: 0 0 clamp(4px, calc(7px * var(--map-plane-inverse-scale, 1)), 22px) var(--status-info-soft); opacity: 0.65; animation: task-card-map-api-read-shimmer 3.2s var(--ease-in-out) infinite',
  },
  '.task-card--map-tile .task-card-map-agent:not(.task-card-map-agent--quiet):not(.task-card-map-agent--api-write):not(.task-card-map-agent--api-read) .task-card-map-agent-dot:not(.task-card-map-agent-dot--hollow)': {
    why: 'active-agent emerald glow halo on the badge-agent dot',
    paint: 'background: var(--status-success); box-shadow: 0 0 8px var(--status-success), 0 0 14px var(--status-success-soft)',
  },
  '.task-card--map-detail .task-card-map-agent:not(.task-card-map-agent--quiet):not(.task-card-map-agent--api-write):not(.task-card-map-agent--api-read) .task-card-map-agent-dot:not(.task-card-map-agent-dot--hollow)': {
    why: 'active-agent emerald glow halo on the badge-agent dot',
    paint: 'background: var(--status-success); box-shadow: 0 0 8px var(--status-success), 0 0 14px var(--status-success-soft)',
  },
  '.task-card-map-agent--quiet .task-card-map-agent-dot': {
    why: 'passive/unfocused quiet pills keep a muted static dot when not hollowed (overridden by .task-card-map-agent-dot--hollow for stale hollow rings in badge-agent-quiet)',
    paint: 'background: var(--text-tertiary); animation: none',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card--map-tile[data-agent-glow="working"]::after': {
    why: 'reduced motion stops the pulse while keeping the steady active-agent glow',
    paint: 'animation: none; opacity: 1',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card--map-detail[data-agent-glow="working"]::after': {
    why: 'reduced motion stops the pulse while keeping the steady active-agent glow',
    paint: 'animation: none; opacity: 1',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card--map-tile[data-agent-glow="api-write"]::after': {
    why: 'reduced motion stops the breathe animation while keeping the Tier-2 api-write glow',
    paint: 'animation: none; opacity: 0.92',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card--map-detail[data-agent-glow="api-write"]::after': {
    why: 'reduced motion stops the breathe animation while keeping the Tier-2 api-write glow',
    paint: 'animation: none; opacity: 0.92',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card--map-tile[data-agent-glow="api-read"]::after': {
    why: 'reduced motion stops the shimmer while keeping the softer Tier-2 api-read glow',
    paint: 'animation: none; opacity: 0.65',
  },
  '@media (prefers-reduced-motion: reduce) | .task-card--map-detail[data-agent-glow="api-read"]::after': {
    why: 'reduced motion stops the shimmer while keeping the softer Tier-2 api-read glow',
    paint: 'animation: none; opacity: 0.65',
  },
  '.map-legend-swatch .map-tile--pulsed': {
    why: 'legend sample only: holds a steady teal border and halo so Brief teal glow never goes blank after the 1400ms pulse or under reduced motion',
    paint: 'border-color: var(--accent-color); box-shadow: 0 0 0 4px var(--accent-soft)',
  },
};
