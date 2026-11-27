import { describe, expect, it } from 'vitest';
import {
  FRONT_MATTER_MAX_KEYS, FRONT_MATTER_MAX_LINES, frontMatterTitle, splitFrontMatter,
  type FrontMatterSplit, type FrontMatterValue,
} from './knowledgeFrontMatter';

/** The synthetic example note head of card 4efb6f86 (KV-8). */
const EXAMPLE_HEAD = [
  '---',
  'title: "Client DNS: Windows, Linux and VPN"',
  'date: 2026-09-06T21:01:15Z',
  'updated: 2026-09-06T21:01:15Z',
  'type: canonical',
  'tags: ["canonical", "dns", "templates"]',
  'visibility: shared',
  'authority: user-stated',
  'confidence: stated',
  'captured-by: broker/EXAMPLE_CREDENTIAL_NAME',
  'ai-first: true',
  '---',
].join('\n');
const EXAMPLE_BODY = '# Client DNS: Windows, Linux and VPN\n\nBody text.\n';
const EXAMPLE = `${EXAMPLE_HEAD}\n${EXAMPLE_BODY}`;

function parsed(split: FrontMatterSplit): ReadonlyMap<string, FrontMatterValue> {
  if (split.status !== 'parsed') throw new Error(`expected parsed, got ${split.status}`);
  return split.properties;
}

describe('splitFrontMatter (KV-8)', () => {
  it('splits the example head into typed properties and leaves the body after the closing fence', () => {
    const split = splitFrontMatter(EXAMPLE);
    expect(split.body).toBe(EXAMPLE_BODY);
    const properties = parsed(split);
    expect([...properties.keys()]).toEqual([
      'title', 'date', 'updated', 'type', 'tags', 'visibility', 'authority', 'confidence', 'captured-by', 'ai-first',
    ]);
    expect(properties.get('title')).toEqual({ kind: 'string', text: 'Client DNS: Windows, Linux and VPN' });
    expect(properties.get('date')).toEqual({ kind: 'date', text: '2026-09-06T21:01:15Z', instant: true });
    expect(properties.get('tags')).toEqual({ kind: 'list', items: [
      { kind: 'string', text: 'canonical' }, { kind: 'string', text: 'dns' }, { kind: 'string', text: 'templates' },
    ] });
    expect(properties.get('captured-by')).toEqual({ kind: 'string', text: 'broker/EXAMPLE_CREDENTIAL_NAME' });
    expect(properties.get('ai-first')).toEqual({ kind: 'boolean', value: true, text: 'true' });
    expect(frontMatterTitle(properties)).toBe('Client DNS: Windows, Linux and VPN');
  });

  it('allows CRLF line ends and a BOM before the opening fence', () => {
    const crlf = `﻿${EXAMPLE.replace(/\n/g, '\r\n')}`;
    const split = splitFrontMatter(crlf);
    expect(split.body).toBe(EXAMPLE_BODY.replace(/\n/g, '\r\n'));
    expect(parsed(split).get('type')).toEqual({ kind: 'string', text: 'canonical' });
    expect(parsed(split).size).toBe(10);
  });

  it('reads a block list, plain scalars, numbers, dates and the empty value', () => {
    const split = splitFrontMatter('---\ntags:\n  - one\n  - "two, three"\n- four\ncount: 42\nratio: -0.5\nday: 2026-09-06\nlocal: 2026-09-06T10:00\nnone: ~\nempty:\nflag: False\n---\nbody');
    const properties = parsed(split);
    expect(properties.get('tags')).toEqual({ kind: 'list', items: [
      { kind: 'string', text: 'one' }, { kind: 'string', text: 'two, three' }, { kind: 'string', text: 'four' },
    ] });
    expect(properties.get('count')).toEqual({ kind: 'number', text: '42' });
    expect(properties.get('ratio')).toEqual({ kind: 'number', text: '-0.5' });
    expect(properties.get('day')).toEqual({ kind: 'date', text: '2026-09-06', instant: false });
    expect(properties.get('local')).toEqual({ kind: 'date', text: '2026-09-06T10:00', instant: false });
    expect(properties.get('none')).toEqual({ kind: 'empty', text: '~' });
    expect(properties.get('empty')).toEqual({ kind: 'empty', text: '' });
    expect(properties.get('flag')).toEqual({ kind: 'boolean', value: false, text: 'False' });
    expect(split.body).toBe('body');
  });

  it('keeps commas inside quotes in an inline list, and both quote styles with their escapes', () => {
    const properties = parsed(splitFrontMatter(`---\ntags: ["a, b", 'it''s', plain, "q\\"uote"]\nnote: 'single # not a comment'\nother: text # a comment\n---\n`));
    expect(properties.get('tags')).toEqual({ kind: 'list', items: [
      { kind: 'string', text: 'a, b' }, { kind: 'string', text: "it's" }, { kind: 'string', text: 'plain' }, { kind: 'string', text: 'q"uote' },
    ] });
    expect(properties.get('note')).toEqual({ kind: 'string', text: 'single # not a comment' });
    expect(properties.get('other')).toEqual({ kind: 'string', text: 'text' });
  });

  it('a missing closing fence splits nothing off: the text comes back unchanged', () => {
    const text = '---\ntitle: Open\nno end here\n';
    expect(splitFrontMatter(text)).toEqual({ status: 'none', body: text });
  });

  it('a nested map is not parsed: the block comes back as written and the body after it', () => {
    const split = splitFrontMatter('---\nouter:\n  inner: value\n---\n# Body\n');
    expect(split).toEqual({ status: 'unparsed', body: '# Body\n', raw: 'outer:\n  inner: value' });
  });

  it('a duplicate key, an anchor, a block scalar, a flow map and an unquoted `: ` are not parsed', () => {
    for (const block of ['a: 1\na: 2', 'a: &x 1', 'a: |\n  text', 'a: {b: 1}', 'a: b: c', 'a: *x', 'a: !tag x', '[a]: b']) {
      const split = splitFrontMatter(`---\n${block}\n---\nbody`);
      expect(split.status, block).toBe('unparsed');
      expect(split.body).toBe('body');
    }
  });

  it('keeps `__proto__` and `constructor` as plain keys (no prototype is touched)', () => {
    const properties = parsed(splitFrontMatter('---\n__proto__: polluted\nconstructor: yes\n---\n'));
    expect(properties.get('__proto__')).toEqual({ kind: 'string', text: 'polluted' });
    expect(properties.get('constructor')).toEqual({ kind: 'string', text: 'yes' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
  });

  it('more keys than the limit, or a block longer than the line limit, is not parsed', () => {
    const many = Array.from({ length: FRONT_MATTER_MAX_KEYS + 1 }, (_, i) => `k${i}: v`).join('\n');
    expect(splitFrontMatter(`---\n${many}\n---\nbody`).status).toBe('unparsed');
    const long = Array.from({ length: FRONT_MATTER_MAX_LINES + 1 }, () => 'tags:').join('\n');
    expect(splitFrontMatter(`---\n${long}\n---\nbody`)).toMatchObject({ status: 'unparsed', body: 'body' });
  });

  it('a 10 000-line block is split off, not parsed, quickly: the body is the text after its closing fence', () => {
    const lines = Array.from({ length: 10_000 }, (_, i) => `key${i}: value`).join('\n');
    const text = `---\n${lines}\n---\n# Body\n`;
    const started = performance.now();
    const split = splitFrontMatter(text);
    expect(performance.now() - started).toBeLessThan(500);
    expect(split).toEqual({ status: 'unparsed', body: '# Body\n', raw: lines });
    // A single hostile line of a megabyte is split off the same way, in linear time.
    const wide = `---\na: ${'x'.repeat(1_000_000)}\n---\nafter`;
    const wideStarted = performance.now();
    expect(splitFrontMatter(wide)).toMatchObject({ status: 'unparsed', body: 'after' });
    expect(performance.now() - wideStarted).toBeLessThan(500);
    // A megabyte of lines with no closing dash line anywhere: nothing is split off, in linear time.
    const open = `---\n${'a: b\n'.repeat(200_000)}`;
    const openStarted = performance.now();
    expect(splitFrontMatter(open)).toEqual({ status: 'none', body: open });
    expect(performance.now() - openStarted).toBeLessThan(1000);
  });

  it('a value of 70 KB, or more lines than the parse limit, is split off and not parsed', () => {
    const big = `---\ntitle: ${'x'.repeat(70 * 1024)}\n---\nbody`;
    expect(splitFrontMatter(big)).toMatchObject({ status: 'unparsed', body: 'body' });
    const many = `---\n${Array.from({ length: 1001 }, (_, i) => `k${i}: v`).join('\n')}\n---\nbody`;
    expect(splitFrontMatter(many)).toMatchObject({ status: 'unparsed', body: 'body' });
  });

  it('a closing line of four dashes, or an indented one, ends the block but is not parsed', () => {
    for (const close of ['----', '  ---', '   -----  ', '---\r']) {
      const split = splitFrontMatter(`---\ntitle: Four\ntype: x\n${close}\nbody`);
      expect(split, JSON.stringify(close)).toEqual(close === '---\r'
        ? { status: 'parsed', body: 'body', properties: expect.any(Map) }
        : { status: 'unparsed', body: 'body', raw: 'title: Four\ntype: x' });
    }
    // Four spaces make it code, not a dash line: no block end there.
    const code = '---\ntitle: x\n    ---\n';
    expect(splitFrontMatter(code)).toEqual({ status: 'none', body: code });
  });

  it('a `---` rule that is not at the very start leaves the text untouched', () => {
    const text = '# Title\n\n---\ntitle: not metadata\n---\n';
    expect(splitFrontMatter(text)).toEqual({ status: 'none', body: text });
    const indented = ' ---\ntitle: x\n---\n';
    expect(splitFrontMatter(indented)).toEqual({ status: 'none', body: indented });
  });

  it('a note with no block comes back identical', () => {
    for (const text of ['', '# Just a note\n', 'plain', '----\nnot a fence\n----\n']) {
      expect(splitFrontMatter(text)).toEqual({ status: 'none', body: text });
    }
  });

  it('an empty block parses to no properties and no title', () => {
    const split = splitFrontMatter('---\n---\nbody');
    expect(parsed(split).size).toBe(0);
    expect(frontMatterTitle(parsed(split))).toBeUndefined();
    expect(split.body).toBe('body');
  });

  it('never throws, whatever it is given', () => {
    expect(() => splitFrontMatter(undefined as unknown as string)).not.toThrow();
    expect(splitFrontMatter(undefined as unknown as string)).toEqual({ status: 'none', body: '' });
    expect(() => splitFrontMatter('---\n"\n---\n')).not.toThrow();
  });
});
