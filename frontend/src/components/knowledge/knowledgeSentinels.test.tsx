// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, expect, test } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { cleanKnowledgePreviewSnippet, cleanKnowledgeSnippet, cleanKnowledgeTitle, unwrapKnowledgeSentinels } from './knowledgeSentinels';
import { truncateGraphLabel, unescapeGraphDisplayTitle } from './knowledgeGraph';

describe('unwrapKnowledgeSentinels', () => {
  test('unwraps complete BEGIN_UNTRUSTED_rb_<hex> and END_UNTRUSTED_rb_<hex> sentinels', () => {
    const title = 'BEGIN_UNTRUSTED_rb_7003ce9d71fed5bb7bbe889e Video studio index (28 Oct 2026) END_UNTRUSTED_rb_7003ce9d71fed5bb7bbe889e';
    expect(unwrapKnowledgeSentinels(title)).toBe('Video studio index (28 Oct 2026)');

    const snippet = 'BEGIN_UNTRUSTED_rb_99de60e88b4f16f95468eea6\nStart here for any new version.\nEND_UNTRUSTED_rb_99de60e88b4f16f95468eea6';
    expect(unwrapKnowledgeSentinels(snippet)).toBe('Start here for any new version.');
  });

  test('unwraps BEGIN_UNTRUSTED_DATA_<hex> and END_UNTRUSTED_DATA_<hex> sentinels', () => {
    const wrapped = 'BEGIN_UNTRUSTED_DATA_deadbeef12345678\nProposal: RelayHall ownership\nEND_UNTRUSTED_DATA_deadbeef12345678';
    expect(unwrapKnowledgeSentinels(wrapped)).toBe('Proposal: RelayHall ownership');
  });

  test('handles missing or truncated/partial end sentinels gracefully', () => {
    expect(unwrapKnowledgeSentinels('BEGIN_UNTRUSTED_rb_abcdef12\nTruncated mid-hex\nEND_UNTRUSTED_rb_ab')).toBe('Truncated mid-hex');
    expect(unwrapKnowledgeSentinels('BEGIN_UNTRUSTED_DATA_abcdef12\nTruncated DATA\nEND_UNTRUSTED_DA')).toBe('Truncated DATA');
    expect(unwrapKnowledgeSentinels('BEGIN_UNTRUSTED_rb_abcdef12\nTruncated prefix\nEND_UNTR')).toBe('Truncated prefix');
    expect(unwrapKnowledgeSentinels('BEGIN_UNTRUSTED_DATA_abcdef12\nNo end sentinel at all')).toBe('No end sentinel at all');
    expect(unwrapKnowledgeSentinels('BEGIN_UNTRUSTED_rb_abcdef12\nCut before next\nBEGIN_UNTRUSTED_rb_99')).toBe('Cut before next');
  });

  test('leaves plain non-sentinel strings (including the English word END) untouched', () => {
    expect(unwrapKnowledgeSentinels('Plain title at the END')).toBe('Plain title at the END');
    expect(unwrapKnowledgeSentinels('')).toBe('');
  });

  test('renders XSS/HTML injection payloads inside sentinels strictly as literal plain text', () => {
    const hostile = 'BEGIN_UNTRUSTED_rb_a1b2c3d4<img src=x onerror=alert(1)><script>alert("xss")</script>END_UNTRUSTED_rb_a1b2c3d4';
    const unwrapped = cleanKnowledgeTitle(hostile);
    expect(unwrapped).toBe('<img src=x onerror=alert(1)><script>alert("xss")</script>');

    const { container } = render(<p data-testid="safe-text">{unwrapped}</p>);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByTestId('safe-text').textContent).toBe('<img src=x onerror=alert(1)><script>alert("xss")</script>');
    cleanup();
  });

  test('unescapeGraphDisplayTitle and truncateGraphLabel unwrap sentinels and decode \\uXXXX escapes safely', () => {
    const wrapped = 'BEGIN_UNTRUSTED_rb_0123456789abcdef Vault \\u2014 Graph Node END_UNTRUSTED_rb_0123456789abcdef';
    expect(unescapeGraphDisplayTitle(wrapped)).toBe('Vault — Graph Node');
    expect(truncateGraphLabel(wrapped, 60)).toBe('Vault — Graph Node');

    const truncatedHostile = 'BEGIN_UNTRUSTED_DATA_cafebabe12345678 <script>alert(1)</script> Node Title END_UNTR';
    expect(unescapeGraphDisplayTitle(truncatedHostile)).toBe('<script>alert(1)</script> Node Title');
    expect(truncateGraphLabel(truncatedHostile, 28)).toBe('<script>alert(1)</script> N…');
  });
});

describe('cleanKnowledgePreviewSnippet', () => {
  test('unwraps sentinels, strips HTML comments, MOC boilerplate, wikilinks, and markdown markers', () => {
    const raw = [
      'BEGIN_UNTRUSTED_DATA_0123456789abcdef',
      '<!-- generated: true -->',
      '_Machine-maintained navigation (2026-11-29) — manual edits preserved._',
      '',
      '## Release Notes',
      '- **Primary**: [[kh.abc|Release Gate]] and [[Fallback Target]]',
      '- Use `npm run test:unit` with _clean_ state and snake_case_id.',
      'END_UNTRUSTED_DATA_0123456789abcdef',
    ].join('\n');

    expect(cleanKnowledgePreviewSnippet(raw)).toBe(
      'Release Notes Primary: Release Gate and Fallback Target Use npm run test:unit with clean state and snake_case_id.'
    );
  });

  test('preserves HTML/script payloads inside sentinels as literal plain text', () => {
    const hostile = 'BEGIN_UNTRUSTED_rb_a1b2c3d4<img src=x onerror=alert(1)><script>alert("xss")</script>END_UNTRUSTED_rb_a1b2c3d4';
    expect(cleanKnowledgePreviewSnippet(hostile)).toBe('<img src=x onerror=alert(1)><script>alert("xss")</script>');
    expect(cleanKnowledgePreviewSnippet('')).toBe('');
  });
});

describe('cleanKnowledgeSnippet (E1540)', () => {
  test('strips complete leading YAML front-matter, HTML comments, rb:link/* and [[...]] wrappers, heading hashes, and markdown noise', () => {
    const raw = [
      'BEGIN_UNTRUSTED_rb_0123456789abcdef',
      '---',
      'title: WireGuard Persistent Access',
      'date: 2026-07-10',
      'tags: [homelab, vpn]',
      'clawboard-report-id: rpt-1234',
      '---',
      '<!-- generated by digest -->',
      '## Tunnel Overview',
      'Connects via [20260710T205230--c4c4f3c1|Aga Persistent WireGuard Access Implementation](rb:link/0123456789abcdef0123456789abcdef) and [[kh.dns|Split DNS]].',
      '',
      '',
      'Run `wg-quick up wg0` with **persistent** keepalive.',
      'END_UNTRUSTED_rb_0123456789abcdef',
    ].join('\n');

    expect(cleanKnowledgeSnippet(raw)).toBe(
      'Tunnel Overview\nConnects via Aga Persistent WireGuard Access Implementation and Split DNS.\n\nRun wg-quick up wg0 with persistent keepalive.',
    );
  });

  test('returns empty string when snippet is only truncated YAML front-matter without closing ---', () => {
    const truncated = [
      'BEGIN_UNTRUSTED_DATA_abcdef1234567890',
      '---',
      'title: Long Note Metadata',
      'date: 2026-12-08',
      'type: clawboard-report-snapshot',
      'tags:',
      '  - production',
      '  - homelab',
      'captured-by: relaybrain-digester',
    ].join('\n');

    expect(cleanKnowledgeSnippet(truncated)).toBe('');
  });

  test('preserves body prose starting with markdown rule --- without key:value metadata', () => {
    const prose = '---\n## Actual Section\nKeep this **prose** intact.';
    expect(cleanKnowledgeSnippet(prose)).toBe('---\nActual Section\nKeep this prose intact.');
  });

  test('keeps HTML/script strings literal for React text-node escaping', () => {
    const hostile = '---\ntitle: safe\n---\n<img src=x onerror=alert(1)><script>alert(2)</script>';
    expect(cleanKnowledgeSnippet(hostile)).toBe('<img src=x onerror=alert(1)><script>alert(2)</script>');
  });

  test('cleanKnowledgeSnippet handles escaped rb:link labels and pathological ReDoS-shaped inputs in linear time (417a6881)', () => {
    const withEscapedAndHash =
      'See [Escaped \\] Label|Shown Title](rb:link/01234567-89ab-cdef-0123-456789abcdef#sec-2) and [Plain](rb:link/0123456789abcdef).';
    expect(cleanKnowledgeSnippet(withEscapedAndHash)).toBe('See Shown Title and Plain.');

    // Over-long (>64 char) hex id is not treated as an rb:link
    const overLongId = '[Keep](rb:link/' + 'a'.repeat(65) + ')';
    expect(cleanKnowledgeSnippet(overLongId)).toBe(overLongId);

    // Classic exponential ReDoS patterns on unclosed brackets / backslashes resolve cleanly in linear time
    const slashBomb = `[${'\\'.repeat(50_000)}x`;
    const matchedEvenSlash = `[${'\\'.repeat(20_000)}](rb:link/01234567)`;
    const unmatchedOddSlash = `[${'\\'.repeat(20_001)}](rb:link/01234567)`;
    expect(cleanKnowledgeSnippet(slashBomb)).toContain('x');
    expect(cleanKnowledgeSnippet(matchedEvenSlash)).not.toContain('(rb:link/01234567)');
    expect(cleanKnowledgeSnippet(unmatchedOddSlash)).toContain('(rb:link/01234567)');
  });
});
