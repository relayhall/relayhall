// @vitest-environment node
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * Owner ruling E1196: every data table on the dashboard sits in THE shared
 * table wrapper (ScrollTable): it scrolls inside its own frame and opens full
 * screen. This walks every non-test source file and finds each `<table` and
 * each `role="table"` grid; each must open directly inside `<ScrollTable`
 * (on the line before, or on its own line), unless it is named below with the
 * reason it is exempt.
 */
const SRC = resolve(__dirname, '../..');

/** file → how many of its tables are exempt, and why. */
const EXEMPT: Record<string, { count: number; why: string }> = {
  'pages/SessionsPage.tsx': {
    count: 2,
    why: 'the MCP tool-call and Tier-0 timelines render INSIDE a row of the Reported agent sessions table, which is wrapped: they scroll and open full screen with it',
  },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

const OPEN = /<table[\s>]|role="table"/;

describe('every data table uses the shared table wrapper (E1196)', () => {
  const found: Array<{ file: string; line: number; wrapped: boolean }> = [];
  for (const path of sourceFiles(SRC)) {
    const file = relative(SRC, path).split('\\').join('/');
    if (file === 'components/ui/ScrollTable.tsx') continue;
    const lines = readFileSync(path, 'utf8').split('\n');
    lines.forEach((text, index) => {
      if (!OPEN.test(text) || /^\s*(\/\/|\*|\/\*)/.test(text)) return;
      const before = text.slice(0, text.search(OPEN));
      const wrapped = before.includes('<ScrollTable') || /<ScrollTable[\s>]/.test(lines[index - 1] ?? '');
      found.push({ file, line: index + 1, wrapped });
    });
  }

  test('the census sees the dashboard tables at all', () => {
    expect(found.length).toBeGreaterThan(30);
  });

  test('each table is wrapped, or exempt by name with its reason', () => {
    const unwrapped = new Map<string, number[]>();
    for (const table of found.filter((entry) => !entry.wrapped)) {
      unwrapped.set(table.file, [...(unwrapped.get(table.file) ?? []), table.line]);
    }
    const unexpected = [...unwrapped.entries()]
      .filter(([file, lines]) => EXEMPT[file]?.count !== lines.length)
      .map(([file, lines]) => `${file}:${lines.join(',')}`);
    expect(unexpected).toEqual([]);
    for (const [file, { count }] of Object.entries(EXEMPT)) {
      expect(unwrapped.get(file)?.length, `${file} exemption is stale`).toBe(count);
    }
  });
});
