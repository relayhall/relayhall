// @vitest-environment jsdom
/**
 * KV-8 (card 4efb6f86): the shared Properties panel. It must keep every key and value as text whatever the parser
 * lets through, so these tests hand it hostile keys and values directly, beside the parser's own output.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { KnowledgeNoteProperties, PROPERTIES_RAW_SHOWN, PROPERTIES_REST_IN_RAW, PROPERTIES_UNREAD } from './KnowledgeNoteProperties';
import { splitFrontMatter, type FrontMatterValue } from './markdown/knowledgeFrontMatter';
import { formatDate } from '../../utils/dateFormat';

afterEach(cleanup);

const HOSTILE = '<img src=x onerror=1><b>bold</b><a href="https://evil.example/">link</a>';
const ACTIVE = 'img, b, a, script, [onerror]';

describe('KnowledgeNoteProperties (KV-8)', () => {
  test('a hostile key and a hostile value are shown as text, never as markup', () => {
    const properties = new Map<string, FrontMatterValue>([
      [HOSTILE, { kind: 'string', text: HOSTILE }],
      ['tags', { kind: 'list', items: [{ kind: 'string', text: HOSTILE }] }],
    ]);
    const { container } = render(<KnowledgeNoteProperties split={{ status: 'parsed', body: '', properties }} />);
    expect(container.querySelector('details')!.open).toBe(false);
    const terms = [...container.querySelectorAll('dt')].map((dt) => dt.textContent);
    expect(terms).toEqual([HOSTILE, 'Tags']);
    expect([...container.querySelectorAll('dd')].map((dd) => dd.textContent)).toEqual([HOSTILE, HOSTILE]);
    expect(container.querySelectorAll(ACTIVE)).toHaveLength(0);
  });

  test('an unparsed block with markup is shown as written in a <pre>, never as markup', () => {
    const split = splitFrontMatter(`---\n${HOSTILE}: [\n**not markdown**\n---\nbody`);
    expect(split.status).toBe('unparsed');
    const { container } = render(<KnowledgeNoteProperties split={split} />);
    const pre = container.querySelector('pre')!;
    expect(pre.textContent).toBe(`${HOSTILE}: [\n**not markdown**`);
    expect(pre.querySelectorAll('*')).toHaveLength(0);
    expect(screen.getByText(PROPERTIES_UNREAD)).toBeInTheDocument();
    expect(container.querySelectorAll(`${ACTIVE}, strong`)).toHaveLength(0);
    expect(screen.queryByText(PROPERTIES_REST_IN_RAW)).toBeNull();
  });

  test('a long unparsed block shows a capped prefix and says the rest is in the Raw view', () => {
    const raw = `title: ${'x'.repeat(70 * 1024)}`;
    const split = splitFrontMatter(`---\n${raw}\n---\nbody`);
    expect(split).toMatchObject({ status: 'unparsed', raw });
    const { container } = render(<KnowledgeNoteProperties split={split} />);
    expect(container.querySelector('pre')!.textContent).toBe(raw.slice(0, PROPERTIES_RAW_SHOWN));
    expect(screen.getByText(PROPERTIES_REST_IN_RAW)).toBeInTheDocument();
  });

  test('a date without a time is formatted from its own parts; a date-time without a zone stays as written', () => {
    const split = splitFrontMatter('---\nday: 2026-09-06\nlocal: 2026-09-06T10:00\nodd: 2026-02-30\nflag: false\n---\n');
    const { container } = render(<KnowledgeNoteProperties split={split} />);
    const rows = [...container.querySelectorAll('dt')].map((dt) => [dt.textContent, (dt.nextElementSibling as HTMLElement).textContent]);
    const day = formatDate(new Date(2026, 8, 6));
    expect(day).toMatch(/^6 Sep/);
    expect(rows).toEqual([['day', day], ['local', '2026-09-06T10:00'], ['odd', '2026-02-30'], ['flag', 'No']]);
    const time = within(container.querySelector('dl')!).getByText(day);
    expect(time.tagName).toBe('TIME');
    expect(time.getAttribute('dateTime')).toBe('2026-09-06');
    expect(time.getAttribute('aria-label')).toBe(`${day} (2026-09-06)`);
  });

  test('nothing is shown for no block or an empty one', () => {
    const { container } = render(<KnowledgeNoteProperties split={splitFrontMatter('# Note')} />);
    expect(container.innerHTML).toBe('');
    const empty = render(<KnowledgeNoteProperties split={splitFrontMatter('---\n---\nbody')} />);
    expect(empty.container.innerHTML).toBe('');
  });
});
