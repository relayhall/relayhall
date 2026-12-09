/**
 * A NOTE'S LEADING METADATA BLOCK (card 4efb6f86, KV-8).
 *
 * A note may start with a block of properties between two `---` lines. Left in
 * the text, the shared renderer drew it as one huge heading (the closing `---`
 * turns the lines above it into a setext heading), which also became the first
 * entry of "On this page" and could become the page title. The reader splits
 * the block off first and shows it as properties beside the note instead.
 *
 * The block is DATA. This is not a YAML parser: it reads a strict, small subset
 * by hand, and anything outside it is "not parsed", so the reader shows the
 * block as written rather than guess at what it means:
 *
 *  - only a block at the very start of the text counts (a BOM before it and
 *    CRLF line ends are allowed); the opening and closing lines are `---`;
 *  - `key: value` at the start of a line, the key letters, digits, `_`, `.` and
 *    `-` (at most FRONT_MATTER_MAX_KEY_CHARS), each key once;
 *  - a value is a plain scalar, a single- or double-quoted string, an inline
 *    list `[a, "b"]` of scalars, or nothing; a key with nothing after it may
 *    take a block list of `- item` lines; a ` #` comment ends a plain value;
 *  - plain scalars are booleans (true/false), numbers, ISO dates (kept as
 *    text), the empty value (`~`, `null`) or text.
 *
 * The block ends at the first later line of three or more dashes (up to three
 * spaces before them): the line the renderer would otherwise read as the
 * underline of one giant heading made of the whole block. It is looked for
 * through the whole text, without a window. Only a block closed by exactly
 * `---` can be parsed; any other closing line (`----`, `  ---`) gives "not
 * parsed", and so does anything outside the subset: nested maps, anchors,
 * aliases, tags, multi-line scalars, block scalars (`|`, `>`), flow maps, a
 * plain value holding `: `, duplicate keys, more than FRONT_MATTER_MAX_KEYS
 * keys or FRONT_MATTER_MAX_LIST_ITEMS items in one list, a block of more than
 * FRONT_MATTER_MAX_LINES lines or FRONT_MATTER_MAX_CHARS characters. A block
 * that is not parsed is still split off: the body is the text after it.
 *
 * No block at all: the text does not start with `---`, or no dash line follows
 * it anywhere (a missing closing fence). Nothing is split off then, because
 * nothing says where a block would end; the body is the text, unchanged, and
 * the renderer draws the opening line as a rule, never a heading.
 *
 * The function never throws, reads the text once (each line once: linear in
 * the input), keeps at most FRONT_MATTER_MAX_LINES + 1 lines for the parser,
 * and keeps properties in a Map, so a key such as `__proto__` or
 * `constructor` is only a key.
 */

/** The block between the fences may hold at most this many lines to be parsed. */
export const FRONT_MATTER_MAX_LINES = 200;
/** ... and at most this many characters. */
export const FRONT_MATTER_MAX_CHARS = 16 * 1024;
export const FRONT_MATTER_MAX_KEYS = 64;
export const FRONT_MATTER_MAX_KEY_CHARS = 64;
export const FRONT_MATTER_MAX_LIST_ITEMS = 64;

export type FrontMatterScalar =
  | { kind: 'string'; text: string }
  | { kind: 'number'; text: string }
  | { kind: 'boolean'; value: boolean; text: string }
  /** An ISO date, kept as text; `instant` when it names a moment (a time and a zone). */
  | { kind: 'date'; text: string; instant: boolean }
  | { kind: 'empty'; text: string };

export type FrontMatterValue = FrontMatterScalar | { kind: 'list'; items: FrontMatterScalar[] };

export type FrontMatterSplit =
  /** No block: `body` is the text itself. */
  | { status: 'none'; body: string }
  | { status: 'parsed'; body: string; properties: ReadonlyMap<string, FrontMatterValue> }
  /** A block outside the subset: `raw` is the text between the fences, as written. */
  | { status: 'unparsed'; body: string; raw: string };

const FENCE = /^---[ \t]*$/;
/** Any line the renderer would take as a setext underline or a rule: it ends the block. */
const DASH_LINE = /^ {0,3}-{3,}[ \t]*$/;
const KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:[ \t]+(.*))?$/;
const LIST_ITEM = /^[ \t]*-(?:[ \t]+(.*))?$/;
const NUMBER = /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?$/;
const BOOLEAN = /^(?:true|True|TRUE|false|False|FALSE)$/;
const EMPTY = /^(?:~|null|Null|NULL)$/;
/** A plain scalar may not start with a YAML indicator (flow, anchor, alias, tag, block scalar, directive, quote). */
const INDICATOR_START = /^[[\]{}&*!|>%@`,"'?#]|^-(?:[ \t]|$)/;
/** A ` #` (or a leading `#`) starts a comment in a plain value. */
const COMMENT = /(?:^|[ \t])#/;

const EMPTY_VALUE: FrontMatterScalar = { kind: 'empty', text: '' };

function lineEnd(text: string, from: number): number {
  const at = text.indexOf('\n', from);
  return at < 0 ? text.length : at;
}

function withoutCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** Split a note's text into its leading metadata block and the body after it. Never throws. */
export function splitFrontMatter(text: string): FrontMatterSplit {
  const source = typeof text === 'string' ? text : '';
  try {
    return split(source);
  } catch {
    return { status: 'none', body: source };
  }
}

function split(text: string): FrontMatterSplit {
  const none: FrontMatterSplit = { status: 'none', body: text };
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  // Only the first few characters are looked at for the opening fence, however long the first line is.
  const head = text.slice(start, start + 16);
  if (!head.startsWith('---')) return none;
  const openEnd = lineEnd(text, start);
  if (openEnd - start > 16 || !FENCE.test(withoutCr(text.slice(start, openEnd))) || openEnd >= text.length) return none;
  const innerStart = openEnd + 1;
  // Only the first FRONT_MATTER_MAX_LINES + 1 lines are kept: one more than that already means "not parsed".
  const lines: string[] = [];
  let count = 0;
  let at = innerStart;
  for (;;) {
    const end = lineEnd(text, at);
    // A dash line starts with at most three spaces and a dash: anything else is ruled out from its first characters.
    const lead = text.slice(at, at + 4).trimStart();
    const line = lead.startsWith('-') ? withoutCr(text.slice(at, end)) : null;
    if (line !== null && DASH_LINE.test(line)) {
      const body = end >= text.length ? '' : text.slice(end + 1);
      const raw = text.slice(innerStart, at).replace(/\r?\n$/, '');
      if (!FENCE.test(line) || count > FRONT_MATTER_MAX_LINES || at - innerStart > FRONT_MATTER_MAX_CHARS) return { status: 'unparsed', body, raw };
      const properties = parseLines(lines);
      return properties ? { status: 'parsed', body, properties } : { status: 'unparsed', body, raw };
    }
    count += 1;
    if (count <= FRONT_MATTER_MAX_LINES + 1) lines.push(line ?? withoutCr(text.slice(at, end)));
    if (end >= text.length) return none;
    at = end + 1;
  }
}

function parseLines(lines: readonly string[]): Map<string, FrontMatterValue> | null {
  const properties = new Map<string, FrontMatterValue>();
  // The key whose value was empty: `- item` lines below it make it a list.
  let listKey: string | null = null;
  for (const line of lines) {
    if (line.trim() === '') continue;
    if (listKey !== null) {
      const item = LIST_ITEM.exec(line);
      if (item) {
        if (item[1] === undefined || item[1].trim() === '') return null;
        const value = plainOrQuoted(item[1].trim());
        if (!value) return null;
        const current = properties.get(listKey);
        const list = current && current.kind === 'list' ? current : { kind: 'list' as const, items: [] as FrontMatterScalar[] };
        if (list.items.length >= FRONT_MATTER_MAX_LIST_ITEMS) return null;
        list.items.push(value);
        properties.set(listKey, list);
        continue;
      }
    }
    // An indented line that is not a list item below an empty key: a nested map or a multi-line value.
    if (/^[ \t]/.test(line)) return null;
    const pair = KEY_LINE.exec(line);
    if (!pair) return null;
    const key = pair[1];
    if (key.length > FRONT_MATTER_MAX_KEY_CHARS || properties.has(key) || properties.size >= FRONT_MATTER_MAX_KEYS) return null;
    const value = parseValue((pair[2] ?? '').trim());
    if (!value) return null;
    properties.set(key, value);
    listKey = value === EMPTY_VALUE ? key : null;
  }
  return properties;
}

/** A value after `key:`: an inline list, a quoted string, a plain scalar, or nothing (then a list may follow). */
function parseValue(rest: string): FrontMatterValue | null {
  if (rest === '') return EMPTY_VALUE;
  if (rest.startsWith('[')) return inlineList(rest);
  if (rest.startsWith('#')) return EMPTY_VALUE;
  return plainOrQuoted(rest);
}

/** A quoted string, or a plain scalar (a ` #` comment after either is allowed). */
function plainOrQuoted(value: string): FrontMatterScalar | null {
  if (value.startsWith('"') || value.startsWith("'")) {
    const quoted = value.startsWith('"') ? doubleQuoted(value, 0) : singleQuoted(value, 0);
    if (!quoted) return null;
    const after = value.slice(quoted.end);
    if (after.trim() !== '' && !/^[ \t]+#/.test(after)) return null;
    return { kind: 'string', text: quoted.text };
  }
  const comment = value.search(COMMENT);
  const plain = (comment < 0 ? value : value.slice(0, comment)).trimEnd();
  return plain === '' ? null : plainScalar(plain);
}

const DOUBLE_ESCAPES = new Map<string, string>([['"', '"'], ['\\', '\\'], ['/', '/'], ['n', '\n'], ['t', '\t']]);

/** A double-quoted string from `start` (its opening quote): the text and the index after the closing quote. */
function doubleQuoted(source: string, start: number): { text: string; end: number } | null {
  let text = '';
  for (let i = start + 1; i < source.length; i += 1) {
    const char = source[i];
    if (char === '"') return { text, end: i + 1 };
    if (char === '\\') {
      const escaped = DOUBLE_ESCAPES.get(source[i + 1] ?? '');
      if (escaped === undefined) return null;
      text += escaped;
      i += 1;
    } else {
      text += char;
    }
  }
  return null;
}

/** A single-quoted string from `start`: `''` is one quote. */
function singleQuoted(source: string, start: number): { text: string; end: number } | null {
  let text = '';
  for (let i = start + 1; i < source.length; i += 1) {
    const char = source[i];
    if (char === "'") {
      if (source[i + 1] === "'") { text += "'"; i += 1; continue; }
      return { text, end: i + 1 };
    }
    text += char;
  }
  return null;
}

/** `[a, "b, c", 'd']`: scalars only, nothing nested. */
function inlineList(source: string): FrontMatterValue | null {
  const items: FrontMatterScalar[] = [];
  let i = 1;
  const skipSpace = () => { while (source[i] === ' ' || source[i] === '\t') i += 1; };
  skipSpace();
  if (source[i] === ']') {
    i += 1;
  } else {
    for (;;) {
      skipSpace();
      if (i >= source.length) return null;
      let item: FrontMatterScalar | null;
      if (source[i] === '"' || source[i] === "'") {
        const quoted = source[i] === '"' ? doubleQuoted(source, i) : singleQuoted(source, i);
        if (!quoted) return null;
        item = { kind: 'string', text: quoted.text };
        i = quoted.end;
      } else {
        const from = i;
        while (i < source.length && source[i] !== ',' && source[i] !== ']') i += 1;
        const plain = source.slice(from, i).trim();
        if (plain === '' || plain.includes('#') || /[[{}]/.test(plain)) return null;
        item = plainScalar(plain);
      }
      if (!item) return null;
      if (items.length >= FRONT_MATTER_MAX_LIST_ITEMS) return null;
      items.push(item);
      skipSpace();
      if (source[i] === ',') { i += 1; continue; }
      if (source[i] === ']') { i += 1; break; }
      return null;
    }
  }
  const after = source.slice(i);
  if (after.trim() !== '' && !/^[ \t]+#/.test(after)) return null;
  return { kind: 'list', items };
}

function plainScalar(plain: string): FrontMatterScalar | null {
  if (INDICATOR_START.test(plain) || plain.includes(': ') || plain.includes(':\t') || plain.endsWith(':')) return null;
  if (EMPTY.test(plain)) return { kind: 'empty', text: plain };
  if (BOOLEAN.test(plain)) return { kind: 'boolean', value: plain.toLowerCase() === 'true', text: plain };
  if (NUMBER.test(plain)) return { kind: 'number', text: plain };
  if (DATE.test(plain)) return { kind: 'date', text: plain, instant: false };
  const dateTime = DATE_TIME.exec(plain);
  if (dateTime) return { kind: 'date', text: plain, instant: dateTime[1] !== undefined };
  return { kind: 'string', text: plain };
}

/** The `title` property as text, when it is one value that is text, a number or a date; otherwise undefined. */
export function frontMatterTitle(properties: ReadonlyMap<string, FrontMatterValue>): string | undefined {
  const value = properties.get('title');
  if (!value || value.kind === 'list' || value.kind === 'empty' || value.kind === 'boolean') return undefined;
  const text = value.text.trim();
  return text === '' ? undefined : text;
}

const TRUNCATED_YAML_LINE = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*:[ \t]*.*|[ \t]*-[ \t]*.*|[ \t]+\S.*|[ \t]*)$/;
const TRUNCATED_YAML_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.-]*:[ \t]*/;

/**
 * Strip complete OR truncated leading YAML front-matter from a search snippet.
 * Returns empty string when a snippet consists exclusively of unclosed leading
 * YAML front-matter so metadata-only excerpts render nothing.
 */
export function stripLeadingFrontMatterForSnippet(raw: string): string {
  if (!raw) return '';
  const split = splitFrontMatter(raw);
  if (split.status !== 'none') return split.body;

  const trimmedStart = raw.replace(/^\uFEFF/, '');
  const openMatch = /^---[ \t]*(?:\r?\n|$)/.exec(trimmedStart);
  if (!openMatch) return raw;

  const afterFence = trimmedStart.slice(openMatch[0].length);
  if (!afterFence.trim()) return '';
  const lines = afterFence.split(/\r?\n/);
  const firstNonEmpty = lines.find((line) => line.trim().length > 0);
  if (!firstNonEmpty || !TRUNCATED_YAML_KEY.test(firstNonEmpty)) return raw;

  const completeLines = lines.slice(0, -1);
  if (completeLines.every((line) => TRUNCATED_YAML_LINE.test(line))) {
    return '';
  }
  return raw;
}
