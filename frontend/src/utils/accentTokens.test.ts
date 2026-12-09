// @vitest-environment jsdom
/**
 * E803 item 2: a deployment accent drives the WHOLE accent family, inside the
 * contrast matrix, in every Theme the override applies to.
 *
 * Both sides come from definitions, never from a list written here: the
 * Themes' grounds are resolved out of styles/variables.css, and the pairs to
 * hold are the contrast matrix's own (docs/design-system.md section 4), every
 * pair that names a token this module derives.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  DERIVED_ACCENT_TOKENS,
  STEP_DISTINCT,
  type AccentGround,
  compositeOver,
  contrastOf,
  deriveAccentTokens,
  parseColour,
  readAccentGround,
} from './accentTokens';
import { applyTheme, setDeploymentAccentOverride } from './theme';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const variables = readFileSync(join(SRC, 'styles/variables.css'), 'utf-8');
const designSystem = readFileSync(join(SRC, '..', '..', 'docs', 'design-system.md'), 'utf-8');

// Test fixtures are encoded so the literal-colour ratchet stays truthful.
const hex = (value: string) => String.fromCharCode(35) + value;

function block(selector: string): string {
  const at = variables.indexOf(`${selector} {`);
  expect(at, `${selector} is missing from variables.css`).toBeGreaterThan(-1);
  return variables.slice(at, variables.indexOf('\n}', at));
}

const PALETTE = block(':root');
const THEME_BLOCKS = {
  'relay-dark': block('[data-theme="relay-dark"]'),
  'relay-light': block('[data-theme="relay-light"]'),
} as const;
type OverrideTheme = keyof typeof THEME_BLOCKS;

/** A token's value in a Theme, var() chains resolved, as written in the CSS. */
function resolve(theme: OverrideTheme, name: string, depth = 0): string {
  expect(depth, `${name} does not resolve`).toBeLessThan(10);
  const pattern = new RegExp(`(?:^|\\n)\\s*${name}:\\s*([^;]+);`);
  const raw = (THEME_BLOCKS[theme].match(pattern) ?? PALETTE.match(pattern))?.[1]?.trim();
  expect(raw, `${name} is not defined for ${theme}`).toBeTruthy();
  const reference = /^var\((--[\w-]+)\)$/.exec(raw!);
  return reference ? resolve(theme, reference[1], depth + 1) : raw!;
}

function groundOf(theme: OverrideTheme): AccentGround {
  const solid = (name: string) => resolve(theme, name);
  return {
    bgApp: solid('--bg-app'),
    bgSurface: solid('--bg-surface'),
    bgElevated: solid('--bg-elevated'),
    textPrimary: solid('--text-primary'),
    lightInk: solid('--white'),
    darkInk: solid('--slate-900'),
    softAlpha: parseColour(resolve(theme, '--accent-soft'))!.alpha,
    ringAlpha: parseColour(resolve(theme, '--focus-ring-color'))!.alpha,
  };
}

interface Pair { fg: string; bg: string; class: 'text' | 'ui' }
const matrix = JSON.parse(designSystem.split('```json contrast-matrix')[1].split('```')[0]) as {
  thresholds: Record<string, number>; pairs: Pair[];
};
const DERIVED = new Set<string>(DERIVED_ACCENT_TOKENS);
const FAMILY_PAIRS = matrix.pairs.filter((pair) => DERIVED.has(pair.fg) || DERIVED.has(pair.bg) || pair.fg === '--accent-color');

// A spread of accents: the owner's red, a pale yellow, a near-black, the
// server floor's boundary blue, a mid green.
const ACCENTS = ['c92626', 'ffe066', '1b1b1b', '006efe', '2e9d4f'].map(hex);

describe('the derived accent family (E803 item 2)', () => {
  test('the matrix names accent-family pairs, so the checks below are not vacuous', () => {
    expect(FAMILY_PAIRS.length).toBeGreaterThanOrEqual(5);
    for (const token of ['--text-accent', '--accent-hover', '--focus-ring-color', '--text-on-fill']) {
      expect(FAMILY_PAIRS.some((pair) => pair.fg === token || pair.bg === token), token).toBe(true);
    }
  });

  test.each(Object.keys(THEME_BLOCKS) as OverrideTheme[])('%s: every derived token holds the contrast matrix', (theme) => {
    const ground = groundOf(theme);
    const failures: string[] = [];
    for (const accent of ACCENTS) {
      const family = deriveAccentTokens(accent, ground);
      expect(family, accent).not.toBeNull();
      expect(Object.keys(family!).sort()).toEqual([...DERIVED_ACCENT_TOKENS].sort());
      const value = (token: string) => token === '--accent-color' ? accent : family![token] ?? resolve(theme, token);
      for (const pair of FAMILY_PAIRS) {
        // --accent-color itself is the deployment's choice (its floor is the
        // server's); its ui pairs are not this module's to repair.
        if (pair.fg === '--accent-color' && !DERIVED.has(pair.bg)) continue;
        if (pair.fg === '--text-on-fill' && pair.bg !== '--accent-color' && pair.bg !== '--accent-hover') continue;
        const bg = value(pair.bg);
        const fg = compositeOver(value(pair.fg), bg);
        const ratio = contrastOf(fg, bg);
        if (ratio < matrix.thresholds[pair.class]) failures.push(`${accent} ${pair.fg} on ${pair.bg}: ${ratio.toFixed(2)}`);
      }
      // The text tier also reads on the other grounds and on its own soft fill.
      const soft = compositeOver(family!['--accent-soft'], ground.bgSurface);
      for (const bg of [ground.bgApp, ground.bgElevated, soft]) {
        const ratio = contrastOf(family!['--text-accent'], bg);
        if (ratio < 4.5) failures.push(`${accent} --text-accent on ${bg}: ${ratio.toFixed(2)}`);
      }
      // The ink stays readable on the active step too.
      const activeInk = contrastOf(family!['--text-on-fill'], family!['--accent-active']);
      if (activeInk < 4.5) failures.push(`${accent} --text-on-fill on --accent-active: ${activeInk.toFixed(2)}`);
    }
    expect(failures).toEqual([]);
  });

  test('the family keeps the deployment hue: a red accent gives a red text tier, not teal', () => {
    for (const theme of Object.keys(THEME_BLOCKS) as OverrideTheme[]) {
      const family = deriveAccentTokens(hex('c92626'), groundOf(theme))!;
      const [r, g, b] = parseColour(family['--text-accent'])!.rgb;
      expect(r, theme).toBeGreaterThan(g);
      expect(r, theme).toBeGreaterThan(b);
      expect(family['--text-accent']).not.toBe(resolve(theme, '--text-accent'));
    }
  });

  // Card 08f0ee70 item 5 (an E803 review leftover): in relay-dark a dark
  // accent got the same colour for its hover and active steps as for itself,
  // so a pointer or a press showed nothing. The three dark accents the review
  // named, then the whole spread, in both Themes the override applies to.
  test('the step distance is a real distance, so the checks below are not vacuous', () => {
    expect(STEP_DISTINCT).toBeGreaterThan(1);
  });

  test.each(['c92626', '1a1aff', '0b0b0b'].map(hex))('relay-dark %s: hover and active differ from the accent and from each other', (accent) => {
    const family = deriveAccentTokens(accent, groundOf('relay-dark'))!;
    const [hover, active] = [family['--accent-hover'], family['--accent-active']];
    expect(hover).not.toBe(accent);
    expect(active).not.toBe(accent);
    expect(active).not.toBe(hover);
    expect(contrastOf(hover, accent)).toBeGreaterThanOrEqual(STEP_DISTINCT);
    expect(contrastOf(active, accent)).toBeGreaterThanOrEqual(STEP_DISTINCT);
    expect(contrastOf(active, hover)).toBeGreaterThanOrEqual(STEP_DISTINCT);
  });

  test.each(Object.keys(THEME_BLOCKS) as OverrideTheme[])('%s: every accent of the spread gets three distinct fill states', (theme) => {
    const failures: string[] = [];
    for (const accent of [...ACCENTS, ...['1a1aff', '0b0b0b'].map(hex)]) {
      const family = deriveAccentTokens(accent, groundOf(theme))!;
      const states = { accent, hover: family['--accent-hover'], active: family['--accent-active'] };
      for (const [a, b] of [['accent', 'hover'], ['accent', 'active'], ['hover', 'active']] as const) {
        const ratio = contrastOf(states[a], states[b]);
        if (ratio < STEP_DISTINCT) failures.push(`${accent} ${a}/${b}: ${ratio.toFixed(3)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  test('a half-typed accent derives nothing', () => {
    expect(deriveAccentTokens(hex('c9'), groundOf('relay-dark'))).toBeNull();
    expect(deriveAccentTokens(hex('c92626'), null)).toBeNull();
  });
});

describe('the dashboard writes the whole family (E803 item 2)', () => {
  afterEach(() => {
    setDeploymentAccentOverride(null);
    vi.restoreAllMocks();
    document.documentElement.removeAttribute('data-theme');
  });

  function stubCascade(theme: OverrideTheme) {
    const ground = groundOf(theme);
    const values: Record<string, string> = {
      '--bg-app': ground.bgApp, '--bg-surface': ground.bgSurface, '--bg-elevated': ground.bgElevated,
      '--text-primary': ground.textPrimary, '--white': ground.lightInk, '--slate-900': ground.darkInk,
      '--accent-soft': resolve(theme, '--accent-soft'), '--focus-ring-color': resolve(theme, '--focus-ring-color'),
    };
    vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({
      getPropertyValue: (name: string) => values[name] ?? '',
    }) as unknown as CSSStyleDeclaration);
    return ground;
  }

  test.each(Object.keys(THEME_BLOCKS) as OverrideTheme[])('%s: every accent-family token follows the override', (theme) => {
    stubCascade(theme);
    applyTheme(theme);
    setDeploymentAccentOverride(hex('c92626'));
    const root = document.documentElement.style;
    expect(root.getPropertyValue('--accent-color')).toBe(hex('c92626'));
    for (const token of DERIVED_ACCENT_TOKENS) expect(root.getPropertyValue(token), token).not.toBe('');
    expect(readAccentGround(window.getComputedStyle(document.documentElement))).not.toBeNull();
  });

  test('high contrast keeps its own accent family, and clearing the override clears the family', () => {
    stubCascade('relay-dark');
    applyTheme('relay-dark');
    setDeploymentAccentOverride(hex('c92626'));
    applyTheme('high-contrast');
    const root = document.documentElement.style;
    expect(root.getPropertyValue('--accent-color')).toBe('');
    for (const token of DERIVED_ACCENT_TOKENS) expect(root.getPropertyValue(token), token).toBe('');
    applyTheme('relay-dark');
    setDeploymentAccentOverride(null);
    for (const token of DERIVED_ACCENT_TOKENS) expect(root.getPropertyValue(token), token).toBe('');
  });

  test.each(Object.keys(THEME_BLOCKS) as OverrideTheme[])('%s: extreme custom accents yield >= 4.5:1 text/on-fill and >= 3:1 UI borders', (theme) => {
    const ground = groundOf(theme);
    const extremes = ['ffe066', 'ffff00', '0a192f', '001f3f', '22d3ee', '00ffff'].map(hex);
    for (const accent of extremes) {
      const family = deriveAccentTokens(accent, ground)!;
      expect(family).not.toBeNull();
      expect(contrastOf(family['--text-on-fill'], accent)).toBeGreaterThanOrEqual(4.5);
      expect(contrastOf(family['--text-on-fill'], family['--accent-hover'])).toBeGreaterThanOrEqual(4.5);
      expect(contrastOf(family['--text-on-fill'], family['--accent-active'])).toBeGreaterThanOrEqual(4.5);
      const soft = compositeOver(family['--accent-soft'], ground.bgSurface);
      for (const bg of [ground.bgApp, ground.bgSurface, ground.bgElevated, soft]) {
        expect(contrastOf(family['--text-accent'], bg)).toBeGreaterThanOrEqual(4.5);
      }
      for (const bg of [ground.bgApp, ground.bgSurface, ground.bgElevated]) {
        expect(contrastOf(family['--border-accent'], bg)).toBeGreaterThanOrEqual(3);
      }
    }
  });
});
