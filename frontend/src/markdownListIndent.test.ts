/**
 * E803 item 4: every surface that renders stored Markdown indents its lists.
 *
 * index.css resets every element's margin and padding to 0, so an <ol> or
 * <ul> the Markdown renderer emits puts its markers on the container's left
 * edge (the Charter showed its numbers on the card border) unless the
 * container restores a list indent. This census derives both sides from the
 * source: the sinks are every element that renders `renderMarkdownSafe(...)`
 * through dangerouslySetInnerHTML or through MarkdownHtml (E1185), found by reading the components, and the
 * indent is a rule in the stylesheets that gives `<sink-class> ol` and
 * `<sink-class> ul` a non-zero padding-left. A new sink without its indent
 * fails here.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, test } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

const files = walk(SRC);
const components = files.filter((f) => f.endsWith('.tsx') && !/\.test\.tsx$/.test(f));
const stylesheets = files.filter((f) => f.endsWith('.css'));
const css = stylesheets.map((f) => fs.readFileSync(f, 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '')).join('\n');

/** The class list of the JSX element whose dangerouslySetInnerHTML renders Markdown. */
function sinks(): Array<{ file: string; classes: string[] }> {
  const found: Array<{ file: string; classes: string[] }> = [];
  for (const file of components) {
    const source = fs.readFileSync(file, 'utf-8');
    for (const match of source.matchAll(/dangerouslySetInnerHTML=\{\{\s*__html:\s*renderMarkdownSafe\(/g)) {
      const open = source.lastIndexOf('<', match.index!);
      const tag = source.slice(open, match.index!);
      const className = /className="([^"]+)"/.exec(tag);
      expect(className, `${path.relative(SRC, file)}: a Markdown sink without a static className`).not.toBeNull();
      found.push({ file: path.relative(SRC, file), classes: className![1].split(/\s+/) });
    }
    // E1185: the same sink through MarkdownHtml (tables get the Expand control); its tag carries className and html.
    for (const match of source.matchAll(/<MarkdownHtml\b[^>]*?\bhtml=\{renderMarkdownSafe\(/g)) {
      const className = /className="([^"]+)"/.exec(match[0]);
      expect(className, `${path.relative(SRC, file)}: a Markdown sink without a static className`).not.toBeNull();
      found.push({ file: path.relative(SRC, file), classes: className![1].split(/\s+/) });
    }
  }
  return found;
}

/** Does some rule give `.<cls> <list>` a non-zero padding-left? */
function indents(cls: string, list: 'ol' | 'ul'): boolean {
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = rule[1].split(',').map((s) => s.trim());
    if (!selectors.some((s) => new RegExp(`\\.${cls}(\\s+|\\s*>\\s*)${list}$`).test(s))) continue;
    const padding = /(?:^|[\s;])padding-(?:left|inline-start)\s*:\s*([^;]+);/.exec(rule[2]);
    if (padding && !/^0(px|rem|em)?$/.test(padding[1].trim())) return true;
  }
  return false;
}

describe('rendered Markdown indents its lists (E803 item 4)', () => {
  const found = sinks();

  test('the census finds the Markdown sinks, so it is not vacuous', () => {
    expect(found.length).toBeGreaterThanOrEqual(3);
    expect(found.some((sink) => sink.file.endsWith('CharterPage.tsx'))).toBe(true);
  });

  test.each(found.map((sink) => [`${sink.file} .${sink.classes[0]}`, sink] as const))('%s indents ol and ul', (_name, sink) => {
    for (const list of ['ol', 'ul'] as const) {
      expect(sink.classes.some((cls) => indents(cls, list)), `${sink.file}: .${sink.classes.join('.')} ${list} has no padding-left`).toBe(true);
    }
  });
});
