import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');

function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const base = match[1]
      .toLowerCase()
      .replace(/[`*_~]/g, '')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-');
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

describe('Admin Services HelpTip docPath integrity (7ffadbb8)', () => {
  const sourceFiles = [
    'frontend/src/pages/ServicesPage.tsx',
    'frontend/src/components/services/ConnectorSelectabilitySwitchPanel.tsx',
    'frontend/src/components/services/ExecutionChoicesSwitchPanel.tsx',
  ];

  test('every docPath resolves to an existing docs markdown file and heading anchor', () => {
    const docPaths: Array<{ file: string; docPath: string }> = [];
    for (const rel of sourceFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      for (const m of content.matchAll(/docPath="([^"]+)"/g)) {
        docPaths.push({ file: rel, docPath: m[1] });
      }
    }

    expect(docPaths.length).toBeGreaterThanOrEqual(5);
    for (const { file, docPath } of docPaths) {
      expect(docPath.startsWith('/docs/'), `${file}: ${docPath}`).toBe(true);
      const [docSlug, anchor] = docPath.slice('/docs/'.length).split('#');
      const mdPath = path.join(REPO_ROOT, 'docs', `${docSlug}.md`);
      expect(fs.existsSync(mdPath), `${file} references missing ${mdPath}`).toBe(true);
      if (anchor) {
        const slugs = headingSlugs(fs.readFileSync(mdPath, 'utf8'));
        expect(slugs.has(anchor), `${file} references missing anchor #${anchor} in ${mdPath}`).toBe(true);
      }
    }
  });
});
