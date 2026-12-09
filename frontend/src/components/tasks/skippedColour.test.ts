// @vitest-environment node
/**
 * E1226.5: a skipped Subtask is decided and done, so its segment is green, a
 * lighter green than completed and distinct from it, in every Theme. Task
 * detail's bar, the Task card's bar and the Map legend all paint it with the
 * one token, --status-skipped; the contrast gate (docs/design-system.md
 * matrix, scripts/check-design-contrast.py) holds it at 3:1 on the surfaces.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');
const variables = read('../../styles/variables.css').replace(/\/\*[\s\S]*?\*\//g, '');
const THEMES = ['relay-dark', 'relay-light', 'high-contrast'];

function themeBlock(theme: string): string {
  const match = new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`).exec(variables);
  expect(match, theme).not.toBeNull();
  return match![1];
}

function resolveHex(block: string, token: string): string {
  const own = new RegExp(`${token}:\\s*([^;]+);`).exec(block)?.[1].trim()
    ?? new RegExp(`${token}:\\s*([^;]+);`).exec(variables)?.[1].trim();
  expect(own, token).toBeTruthy();
  const ref = /^var\((--[\w-]+)\)$/.exec(own!);
  return ref ? resolveHex(block, ref[1]) : own!;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const greenness = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return g > r && g > b;
};

describe('skipped Subtasks are a lighter green than completed (E1226.5)', () => {
  test.each(THEMES)('%s binds --status-skipped to a green lighter than completed', (theme) => {
    const block = themeBlock(theme);
    const skipped = resolveHex(block, '--status-skipped');
    const completed = resolveHex(block, '--status-success-strong');
    expect(skipped).not.toBe(completed);
    expect(greenness(skipped), skipped).toBe(true);
    expect(luminance(skipped)).toBeGreaterThan(luminance(completed));
  });

  test('Task detail, the Task card and the Map legend paint skipped with that token', () => {
    expect(read('SubtaskList.css')).toMatch(/\.subtask-progress-skipped \{\n[^}]*background: linear-gradient\(90deg, var\(--status-skipped\), var\(--status-skipped\)\);/);
    expect(read('TaskCard.css')).toContain('.bar-skipped { background: var(--status-skipped); }');
    expect(read('../map/mapLegend.ts')).toContain("token('--status-skipped')");
  });
});
