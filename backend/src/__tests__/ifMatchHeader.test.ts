import type { Request } from 'express';
import { parseIfMatchHeaderValue, readIfMatchHeader } from '../utils/ifMatchHeader';
import { ifMatchRevision as pluginHostIfMatchRevision } from '../routes/pluginHost';
import { PluginRevisionError } from '../services/PluginSettingsService';

describe('ifMatchHeader linear O(n) parser (CodeQL js/polynomial-redos remediation)', () => {
  it('matches legacy /^"+|"+$/g + trim semantics across normal and quoted ETags', () => {
    const cases: Array<[unknown, string]> = [
      [undefined, ''],
      [null, ''],
      [['"rev-1"', '"rev-2"'], ''],
      ['', ''],
      ['""""', ''],
      ['rev-123', 'rev-123'],
      ['"rev-123"', 'rev-123'],
      ['""rev-123""', 'rev-123'],
      ['"  rev-123  "', 'rev-123'],
      ['  "rev-123"  ', '"rev-123"'],
      ['"rev-123', 'rev-123'],
      ['rev-123"', 'rev-123'],
      ['abc""def', 'abc""def'],
      ['0', '0'],
      ['"42"', '42'],
    ];
    for (const [input, expected] of cases) {
      expect(parseIfMatchHeaderValue(input)).toBe(expected);
      if (typeof input === 'string') {
        expect(parseIfMatchHeaderValue(input)).toBe(input.replace(/^"+|"+$/g, '').trim());
      }
    }
  });

  it('reads req.headers["if-match"] safely and rejects array headers cleanly', () => {
    expect(readIfMatchHeader({ headers: { 'if-match': ' "abc-uuid" ' } } as unknown as Pick<Request, 'headers'>)).toBe('"abc-uuid"');
    expect(readIfMatchHeader({ headers: { 'if-match': '"abc-uuid"' } } as unknown as Pick<Request, 'headers'>)).toBe('abc-uuid');
    expect(readIfMatchHeader({ headers: {} } as unknown as Pick<Request, 'headers'>)).toBe('');
    expect(readIfMatchHeader({ headers: { 'if-match': ['"1"', '"2"'] } } as unknown as Pick<Request, 'headers'>)).toBe('');
  });

  it('handles 200,000-char adversarial ReDoS quote payloads in linear sub-500ms time', () => {
    const middleQuotes = 'a' + '"'.repeat(200_000) + 'b';
    const leadingQuotes = '"'.repeat(200_000) + 'x';
    const trailingQuotes = 'x' + '"'.repeat(200_000);

    const t0 = performance.now();
    expect(parseIfMatchHeaderValue(middleQuotes)).toBe(middleQuotes);
    expect(parseIfMatchHeaderValue(leadingQuotes)).toBe('x');
    expect(parseIfMatchHeaderValue(trailingQuotes)).toBe('x');
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);

    const badReq = { headers: { 'if-match': leadingQuotes } } as unknown as Request;
    const t1 = performance.now();
    expect(() => pluginHostIfMatchRevision(badReq)).toThrow(PluginRevisionError);
    expect(performance.now() - t1).toBeLessThan(500);
  });

  it('preserves pluginHost.ifMatchRevision numeric validation on valid quoted/unquoted revisions', () => {
    expect(pluginHostIfMatchRevision({ headers: { 'if-match': '0' } } as unknown as Request)).toBe(0);
    expect(pluginHostIfMatchRevision({ headers: { 'if-match': '"17"' } } as unknown as Request)).toBe(17);
    expect(() => pluginHostIfMatchRevision({ headers: {} } as unknown as Request)).toThrow(PluginRevisionError);
  });
});
