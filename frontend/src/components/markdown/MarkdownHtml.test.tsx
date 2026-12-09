// @vitest-environment jsdom
import { afterEach, describe, expect, test } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import '@testing-library/jest-dom/vitest';
import { MarkdownHtml } from './MarkdownHtml';
import { renderMarkdownSafe } from '../../utils/renderMarkdown';
import { renderTaskMarkdown } from '../tasks/renderTaskMarkdown';
import { wrapMarkdownTables } from '../../utils/markdownTables';

afterEach(() => { cleanup(); });

const HEADERS = ['Slice', 'Owner', 'Branch', 'Base', 'Gate', 'Fast CI', 'Review', 'Leftovers'];
const WIDE_TABLE = [
  `| ${HEADERS.join(' | ')} |`,
  `|${HEADERS.map(() => '---').join('|')}|`,
  '| S1 | lane a | claude/one | ce2455d5 | fast | green | pending | none |',
  '| S2 | lane b | claude/two | ce2455d5 | fast | red | pending | a long cell that would otherwise squeeze every other column into one letter per line |',
  '| S3 | lane c | claude/three | ce2455d5 | fast | green | ready | none |',
].join('\n');

function container(html: string) {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

describe('E1185 Markdown tables: shared renderers', () => {
  test.each([
    ['renderTaskMarkdown', renderTaskMarkdown],
    ['renderMarkdownSafe', renderMarkdownSafe],
  ])('%s renders a GFM table inside a scroll frame with an Expand control', (_name, render) => {
    const host = container(render(`Intro\n\n${WIDE_TABLE}\n\nAfter`));
    const frame = host.querySelector('.scroll-table');
    expect(frame).not.toBeNull();
    const scroll = frame!.querySelector('.scroll-table-viewport');
    expect(scroll).not.toBeNull();
    expect(scroll!.getAttribute('role')).toBe('region');
    expect(scroll!.getAttribute('tabindex')).toBe('0');
    expect(scroll!.getAttribute('aria-label')).toBeTruthy();
    const table = scroll!.querySelector(':scope > table');
    expect(table).not.toBeNull();
    expect(Array.from(table!.querySelectorAll('thead th')).map((th) => th.textContent)).toEqual(HEADERS);
    expect(table!.querySelectorAll('tbody tr')).toHaveLength(3);
    const button = frame!.querySelector('button.scroll-table-expand');
    expect(button?.textContent).toBe('Expand table');
    expect(button?.getAttribute('type')).toBe('button');
    expect(button?.hasAttribute('data-scroll-table-expand')).toBe(true);
    // Text outside the table is untouched.
    expect(host.querySelectorAll('p')).toHaveLength(2);
  });

  test('every table gets its own frame', () => {
    const html = renderMarkdownSafe(`| a | b |\n|---|---|\n| 1 | 2 |\n\ntext\n\n| c |\n|---|\n| 3 |`);
    const host = container(html);
    expect(host.querySelectorAll('.scroll-table')).toHaveLength(2);
    expect(host.querySelectorAll('.scroll-table-viewport > table')).toHaveLength(2);
  });

  test('markup without a table is returned unchanged', () => {
    expect(wrapMarkdownTables('<p>no tables</p>')).toBe('<p>no tables</p>');
    expect(renderMarkdownSafe('just *text*')).not.toContain('scroll-table');
  });

  test('the frame is added before the sanitizer: raw table HTML stays sanitized', () => {
    const html = renderTaskMarkdown('<table onmouseover="alert(1)"><tr><td><img src=x onerror="alert(2)">cell</td></tr></table>');
    expect(html).not.toContain('onmouseover');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('alert');
    const host = container(html);
    expect(host.querySelector('.scroll-table-viewport table')).not.toBeNull();
  });
});

describe('E1185 Expand table dialog', () => {
  function renderWide() {
    const view = render(<MarkdownHtml className="task-detail-markdown" html={renderTaskMarkdown(WIDE_TABLE)} />);
    return { ...view, expand: screen.getByRole('button', { name: 'Expand table' }) };
  }

  test('opens a labelled modal dialog holding a copy of the table', () => {
    const { expand } = renderWide();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(expand);
    const dialog = screen.getByRole('dialog', { name: 'Table' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const copy = within(dialog).getByRole('table');
    expect(within(copy).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(HEADERS);
    // The inline table stays where it was.
    expect(screen.getAllByRole('table')).toHaveLength(2);
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close table' }));
  });

  test('Escape closes the dialog and focus returns to the Expand control', () => {
    const { expand } = renderWide();
    expand.focus();
    fireEvent.click(expand);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => { fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    return new Promise<void>((done) => setTimeout(() => {
      expect(document.activeElement).toBe(expand);
      done();
    }, 5));
  });

  test('Tab and Shift+Tab stay inside the dialog', () => {
    const { expand } = renderWide();
    fireEvent.click(expand);
    const dialog = screen.getByRole('dialog');
    const close = within(dialog).getByRole('button', { name: 'Close table' });
    const body = dialog.querySelector('.table-expand-dialog-body') as HTMLElement;
    body.focus();
    fireEvent.keyDown(body, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(body);
  });

  test('the Close button and a backdrop click close it; a click inside does not', () => {
    const { expand } = renderWide();
    fireEvent.click(expand);
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('table')[0]);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close table' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(expand);
    fireEvent.click(document.querySelector('.table-expand-dialog-backdrop')!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('the Expand click does not reach parent click handlers', () => {
    let parentClicks = 0;
    render(
      <div onClick={() => { parentClicks += 1; }}>
        <MarkdownHtml html={renderMarkdownSafe(WIDE_TABLE)} />
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    expect(parentClicks).toBe(0);
    fireEvent.click(document.querySelector('.table-expand-dialog-backdrop')!);
    expect(parentClicks).toBe(0);
  });

  test('renders as an article when asked (Charter)', () => {
    const { container: host } = render(<MarkdownHtml as="article" className="charter-content" html={renderMarkdownSafe(WIDE_TABLE)} />);
    expect(host.querySelector('article.charter-content .scroll-table')).not.toBeNull();
  });
});

describe('E1185 V-10: board markup cannot pose as the control, and windows do not cover the dialog', () => {
  const FORGED = '<div class="scroll-table"><div class="scroll-table-toolbar">'
    + '<a href="https://example.test/elsewhere" data-scroll-table-expand="">Read more</a></div>'
    + '<div class="scroll-table-viewport"><table><caption>Enter your password</caption>'
    + '<thead><tr><th>x</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table></div></div>';

  test('a forged frame around a link: the click is left alone (no dialog, navigation not cancelled)', () => {
    render(<MarkdownHtml html={renderMarkdownSafe(FORGED)} />);
    const link = screen.getByRole('link', { name: 'Read more' });
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('a forged button is stripped by V-23 and the framed table still opens only the fixed-title dialog', () => {
    const forgedButton = FORGED.replace('<a href="https://example.test/elsewhere" data-scroll-table-expand="">Read more</a>',
      '<button type="button" data-scroll-table-expand="">Read more</button>');
    render(<MarkdownHtml html={renderMarkdownSafe(forgedButton)} />);
    expect(screen.queryByRole('button', { name: 'Read more' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    const dialog = screen.getByRole('dialog', { name: 'Table' });
    expect(screen.queryByRole('dialog', { name: /password/i })).toBeNull();
    // The caption is shown as table content only.
    expect(within(dialog).getByText('Enter your password').tagName).toBe('CAPTION');
  });

  test('a real Markdown table with a caption-like first line still opens as "Table"', () => {
    render(<MarkdownHtml html={renderTaskMarkdown(WIDE_TABLE)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    expect(screen.getByRole('dialog', { name: 'Table' })).toBeInTheDocument();
  });

  test('expanded from inside a window (the Charter version window): drawn above it and focus inside the dialog', () => {
    render(
      <div className="charter-modal-backdrop">
        <div className="charter-modal"><MarkdownHtml as="article" className="charter-content" html={renderMarkdownSafe(WIDE_TABLE)} /></div>
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }));
    const dialog = screen.getByRole('dialog', { name: 'Table' });
    // Portalled to the body, outside the window's stacking context.
    expect(dialog.closest('.charter-modal-backdrop')).toBeNull();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close table' }));
    // And its layer is above the window's, resolved from the stylesheets.
    const src = resolve(__dirname, '../..');
    const variables = readFileSync(resolve(src, 'styles/variables.css'), 'utf8');
    const token = (name: string) => Number(new RegExp(`${name}:\\s*(\\d+)`).exec(variables)![1]);
    const layerOf = (css: string, selector: string) => {
      const body = new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(css)![1];
      const value = /z-index:\s*([^;]+);/.exec(body)![1].trim();
      const viaToken = /^var\((--[\w-]+)\)$/.exec(value);
      return viaToken ? token(viaToken[1]) : Number(value);
    };
    const dialogLayer = layerOf(readFileSync(resolve(src, 'components/ui/ScrollTable.css'), 'utf8'), '.table-expand-dialog-backdrop');
    const windowLayer = layerOf(readFileSync(resolve(src, 'pages/CharterPage.css'), 'utf8'), '.charter-modal-backdrop');
    expect(windowLayer).toBe(1000);
    expect(dialogLayer).toBeGreaterThan(windowLayer);
  });
});

describe('E1185 table styles use design tokens only', () => {
  const css = readFileSync(resolve(__dirname, '../ui/ScrollTable.css'), 'utf8');

  test('no colour literals and only scale font sizes', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/i);
    for (const match of css.matchAll(/font-size:\s*([^;]+);/g)) {
      expect(match[1]).toMatch(/^var\(--text-(?:2xl|xl|sm|xs)\)$/);
    }
  });

  test('wide tables scroll inside the frame and have header, borders and zebra rows', () => {
    expect(css).toMatch(/\.scroll-table-viewport \{[^}]*overflow-x: auto;/);
    expect(css).toMatch(/inline-size: max-content;/);
    expect(css).toMatch(/tbody tr:nth-child\(even\) td[^{]*\{[^}]*background: var\(--/);
    expect(css).toMatch(/ th,\n[^{]*\{[^}]*background: var\(--bg-elevated\)/);
  });
});
