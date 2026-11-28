/**
 * BUNDLE GUARD, SOURCE HALF (card d1063d31, design v5 §6: "the main chunk grows
 * by at most 10 KB"; Mermaid loaded only when a note has a diagram).
 *
 * The heavy dependencies reach the browser only through lazy edges:
 *  - `mermaid` is imported by the diagram frame's entry alone, which nothing
 *    in the dashboard imports (it is built as its own script);
 *  - `highlight.js` only by knowledgeHighlight.ts, which is only ever
 *    `import()`ed;
 *  - `marked-footnote` only by the renderer, which is reached only through the
 *    lazily imported KnowledgeMarkdownView.
 * The measured half (main chunk size before and after) is in the lane's
 * evidence Report, from two real builds.
 */
import { describe, expect, test } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}
const FILES = sources(SRC).map((path) => ({ path: relative(SRC, path).split('\\').join('/'), text: readFileSync(path, 'utf-8') }));

/** Files that import `pattern` at run time (`import … from` or a bare `import '…'`; `import type` is erased). */
function staticImporters(pattern: RegExp): string[] {
  return FILES.filter((file) => [...file.text.matchAll(/(?:^|\n)\s*import\s+(?!type\s)(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)]
    .some((match) => pattern.test(match[1]))).map((file) => file.path).sort();
}
/** Files that reference `pattern` through a dynamic `import('…')`. */
function dynamicImporters(pattern: RegExp): string[] {
  return FILES.filter((file) => [...file.text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)]
    .some((match) => pattern.test(match[1]))).map((file) => file.path).sort();
}

describe('heavy knowledge-reader dependencies stay off the main chunk', () => {
  test('mermaid is imported by the diagram frame entry alone, and nothing imports that entry', () => {
    expect(staticImporters(/^mermaid(\/|$)/)).toEqual(['diagramFrame/main.ts']);
    expect(dynamicImporters(/^mermaid(\/|$)/)).toEqual([]);
    expect([...staticImporters(/diagramFrame\//), ...dynamicImporters(/diagramFrame\//)]).toEqual([]);
  });

  test('highlight.js is imported only by knowledgeHighlight.ts, which is only imported lazily', () => {
    expect(staticImporters(/^highlight\.js(\/|$)/)).toEqual(['components/knowledge/markdown/knowledgeHighlight.ts']);
    expect(staticImporters(/knowledgeHighlight$/)).toEqual([]);
    expect(dynamicImporters(/knowledgeHighlight$/)).toEqual(['components/knowledge/markdown/KnowledgeMarkdownView.tsx']);
  });

  test('the renderer (and marked-footnote) is reached only through the lazily imported view', () => {
    expect(staticImporters(/^marked-footnote$/)).toEqual(['components/knowledge/markdown/knowledgeMarkdown.ts']);
    expect(staticImporters(/markdown\/knowledgeMarkdown$|^\.\/knowledgeMarkdown$/)).toEqual(['components/knowledge/markdown/KnowledgeMarkdownView.tsx']);
    expect(staticImporters(/KnowledgeMarkdownView$/)).toEqual([]);
    expect(dynamicImporters(/KnowledgeMarkdownView$/).length).toBeGreaterThan(0);
  });
});
