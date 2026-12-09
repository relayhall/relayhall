// @vitest-environment jsdom
/**
 * E1191 (tester ticket RELAYHAL-6) on the knowledge search console: the result
 * count, "Show more from <source>", the visible "Filters:" label and the honest
 * "No close match" line.
 *
 * PARITY: resultsCountText and answerNoCloseMatch render
 * docs/contracts/knowledge-v2/fixtures-results-summary-v1.json exactly as the
 * backend (MCP) suite and the CLI suite do. The floor is the source's own
 * (`match.strength`); the console never hides or re-orders a result for it.
 */
import '@testing-library/jest-dom/vitest';
import fs from 'fs';
import path from 'path';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { vi, test, expect, afterEach, beforeEach, describe } from 'vitest';
import { KnowledgePage } from './KnowledgePage';
import { authenticatedFetch } from '../utils/auth';
import {
  KNOWLEDGE_LIMIT_PER_SOURCE, KNOWLEDGE_LIMIT_PER_SOURCE_MAX, NO_CLOSE_MATCH_TEXT, answerNoCloseMatch, resultsCountText,
  type KnowledgeHit,
} from '../components/knowledge/knowledgeModel';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

interface SummaryCase { name: string; groups: Array<{ results: Array<{ strength?: string }> }>; countText: string | null; noCloseMatch: boolean }
const SUMMARY = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../docs/contracts/knowledge-v2/fixtures-results-summary-v1.json'), 'utf8')) as {
  rules: { noCloseMatchText: string }; cases: SummaryCase[];
};

const NOTES = 'a1111111-1111-4111-8111-111111111111';
const CODE = 'b2222222-2222-4222-8222-222222222222';
const SOURCES = [
  { id: NOTES, name: 'Team notes', slug: 'team-notes', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] },
  { id: CODE, name: 'Code map', slug: 'code-map', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] },
];
const coverageOf = (answered: string[]) => ({
  consulted: answered, answered, timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [],
  truncatedResults: [], invalidResults: [], searchedCategories: answered.map((id) => ({ id, categories: 'all' })), archive: { included: false, declaredBy: [] },
});
function hits(prefix: string, count: number, strength?: 'weak' | 'strong'): KnowledgeHit[] {
  return Array.from({ length: count }, (_, i) => ({
    handle: `kh.${prefix}-${i}`, title: `${prefix} ${i + 1}`, snippet: '', contentKind: 'docs', category: 'relaybrain:note',
    compartment: { id: 'c-1', label: 'Shared' }, score: 0.5, ...(strength ? { match: { meaning: 0.6, words: 0, strength } } : {}),
  }) as KnowledgeHit);
}

type Plan = { notes: number; code: number; strength?: 'weak' | 'strong'; moreNotes?: number | 'fail'; moreTruncated?: boolean };
function serve(plan: Plan): void {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'p-1', kind: 'human', handle: 'reader', status: 'active' } });
    if (url.includes('/knowledge-sources')) return ok({ success: true, sources: SOURCES });
    if (url.includes('/knowledge-queries')) {
      const body = JSON.parse(String(init?.body)) as { sources?: string[]; limitPerSource: number };
      if (body.limitPerSource === KNOWLEDGE_LIMIT_PER_SOURCE_MAX) {
        if (plan.moreNotes === 'fail') return { ok: false, status: 503, json: async () => ({ success: false, error: 'busy', code: 'source_unavailable' }) } as Response;
        return ok({ success: true, coverage: { ...coverageOf([NOTES]), ...(plan.moreTruncated ? { truncatedResults: [NOTES] } : {}) }, groups: [{ sourceId: NOTES, sourceSlug: 'team-notes', results: hits('Note', plan.moreNotes ?? plan.notes, plan.strength) }], auditRef: 'ka_' + 'b'.repeat(32) });
      }
      return ok({ success: true, coverage: coverageOf([NOTES, CODE]), groups: [
        { sourceId: NOTES, sourceSlug: 'team-notes', results: hits('Note', plan.notes, plan.strength) },
        { sourceId: CODE, sourceSlug: 'code-map', results: hits('Code', plan.code, plan.strength) },
      ], auditRef: 'ka_' + 'a'.repeat(32) });
    }
    throw new Error('unexpected read ' + url);
  });
}
async function searchFor(text: string) {
  await screen.findByText(/^Searching /);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Search' })).not.toBeDisabled());
  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByLabelText('Search coverage');
}
const queryBodies = () => vi.mocked(authenticatedFetch).mock.calls
  .filter(([url]) => String(url).includes('/knowledge-queries'))
  .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
const resultTitles = () => within(screen.getByLabelText('Results')).getAllByRole('button', { name: /^(Note|Code) \d+$/ }).map((b) => b.textContent);

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); localStorage.clear(); });

describe('the parity fixture', () => {
  test('the no-close-match words are the fixture words', () => {
    expect(NO_CLOSE_MATCH_TEXT).toBe(SUMMARY.rules.noCloseMatchText);
  });
  test.each(SUMMARY.cases.map((entry) => [entry.name, entry] as const))('%s', (_name, entry) => {
    const groups = entry.groups.map((g) => ({ results: g.results.map((r) => (r.strength ? { match: { words: 0, strength: r.strength } } : {})) as KnowledgeHit[] }));
    expect(resultsCountText(groups)).toBe(entry.countText);
    expect(answerNoCloseMatch(groups)).toBe(entry.noCloseMatch);
  });
});

describe('the console', () => {
  test('filters carry a visible "Filters:" label and the results a count line', async () => {
    serve({ notes: 8, code: 3, strength: 'strong' });
    render(<KnowledgePage />);
    expect(within(await screen.findByRole('group', { name: 'Search filters' })).getByText('Filters:')).toBeVisible();
    await searchFor('release gate');
    expect(screen.getByText('11 results from 2 sources')).toBeInTheDocument();
    expect(screen.queryByText(NO_CLOSE_MATCH_TEXT)).not.toBeInTheDocument();
  });

  test('when every source rates its results weak, "No close match" stands above them and every result is still shown, in order', async () => {
    serve({ notes: 2, code: 1, strength: 'weak' });
    render(<KnowledgePage />);
    await searchFor('blorptak vemmish');
    expect(screen.getByText(NO_CLOSE_MATCH_TEXT)).toHaveAttribute('role', 'status');
    expect(resultTitles()).toEqual(['Note 1', 'Code 1', 'Note 2']);
    expect(screen.getByText('3 results from 2 sources')).toBeInTheDocument();
  });

  test('results without any rating say nothing about closeness', async () => {
    serve({ notes: 2, code: 0 });
    render(<KnowledgePage />);
    await searchFor('anything');
    expect(screen.getByText('2 results from 1 source')).toBeInTheDocument();
    expect(screen.queryByText(NO_CLOSE_MATCH_TEXT)).not.toBeInTheDocument();
  });

  test('"Show more from <source>" asks that one source for 25 with the same search and puts its answer in place', async () => {
    serve({ notes: KNOWLEDGE_LIMIT_PER_SOURCE, code: 3, moreNotes: 12 });
    render(<KnowledgePage />);
    await searchFor('release gate');
    expect(screen.queryByRole('button', { name: 'Show more from Code map' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show more from Team notes' }));
    await screen.findByText('All 12 results from Team notes are shown.');
    const [first, more] = queryBodies();
    expect(first.limitPerSource).toBe(KNOWLEDGE_LIMIT_PER_SOURCE);
    expect(more).toEqual({ ...first, sources: [NOTES], limitPerSource: KNOWLEDGE_LIMIT_PER_SOURCE_MAX });
    expect(screen.getByText('15 results from 2 sources')).toBeInTheDocument();
    expect(resultTitles().filter((t) => t?.startsWith('Note'))).toEqual(Array.from({ length: 12 }, (_, i) => `Note ${i + 1}`));
    expect(screen.queryByRole('button', { name: /^Show more/ })).not.toBeInTheDocument();
  });

  test('at 25 the console says it is the most one search returns, and the by-source view carries the same control', async () => {
    serve({ notes: KNOWLEDGE_LIMIT_PER_SOURCE, code: 0, moreNotes: KNOWLEDGE_LIMIT_PER_SOURCE_MAX });
    render(<KnowledgePage />);
    await searchFor('release gate');
    fireEvent.click(screen.getByRole('radio', { name: 'By source' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show more from Team notes' }));
    await screen.findByText(/^Showing the first 25 results from Team notes, the most one search returns per source\./);
  });

  test('when the "more" answer reports its source truncated, the console gives a plain count, never "All"', async () => {
    serve({ notes: KNOWLEDGE_LIMIT_PER_SOURCE, code: 0, moreNotes: 12, moreTruncated: true });
    render(<KnowledgePage />);
    await searchFor('release gate');
    fireEvent.click(screen.getByRole('button', { name: 'Show more from Team notes' }));
    expect(await screen.findByText('Showing 12 results from Team notes.')).toBeInTheDocument();
    expect(screen.queryByText(/^All \d+ results from/)).not.toBeInTheDocument();
  });

  test('a failed "Show more" keeps the first results and says so', async () => {
    serve({ notes: KNOWLEDGE_LIMIT_PER_SOURCE, code: 1, moreNotes: 'fail' });
    render(<KnowledgePage />);
    await searchFor('release gate');
    fireEvent.click(screen.getByRole('button', { name: 'Show more from Team notes' }));
    expect(await screen.findByText(/^More results from Team notes could not be loaded; the first results are kept\./)).toBeInTheDocument();
    expect(screen.getByText('9 results from 2 sources')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show more from Team notes' })).not.toBeDisabled();
  });

  test('E1540: cleans YAML front-matter and rb:link/* noise in result snippets, hides metadata-only snippets, and keeps explain honest', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
      if (url.endsWith('/principals/me')) return ok({ principal: { id: 'p-1', kind: 'human', handle: 'reader', status: 'active' } });
      if (url.includes('/knowledge-sources')) return ok({ success: true, sources: [SOURCES[0]] });
      if (url.includes('/knowledge-queries')) {
        return ok({
          success: true,
          coverage: coverageOf([NOTES]),
          groups: [{
            sourceId: NOTES,
            sourceSlug: 'team-notes',
            results: [
              {
                handle: 'kh.fm-body',
                title: 'Aga WireGuard Runbook',
                snippet: [
                  'BEGIN_UNTRUSTED_rb_0123456789abcdef',
                  '---',
                  'title: Aga WireGuard Runbook',
                  'captured-by: relaybrain-secret-tag',
                  '---',
                  '<!-- auto -->',
                  '## Tunnel Setup',
                  'See [20260710T205230--c4c4f3c1|Aga WireGuard Guide](rb:link/0123456789abcdef0123456789abcdef).',
                  'END_UNTRUSTED_rb_0123456789abcdef',
                ].join('\n'),
                contentKind: 'docs',
                category: 'relaybrain:note',
                compartment: { id: 'c-1', label: 'Shared' },
                score: 0.9,
                match: { meaning: 0.85, words: 0.5, strength: 'strong' },
              },
              {
                handle: 'kh.fm-only',
                title: 'Metadata Only Note',
                snippet: '---\ntitle: Metadata Only Note\ntags:\n  - captured-by: relaybrain-secret-tag\n',
                contentKind: 'docs',
                category: 'relaybrain:note',
                compartment: { id: 'c-1', label: 'Shared' },
                score: 0.4,
                match: { meaning: 0.4, words: 0, strength: 'weak' },
              },
            ],
          }],
          auditRef: 'ka_' + 'c'.repeat(32),
        });
      }
      throw new Error('unexpected read ' + url);
    });

    render(<KnowledgePage />);
    await searchFor('relaybrain-secret-tag');

    const snippets = [...document.querySelectorAll('.knowledge-snippet')].map((el) => el.textContent);
    expect(snippets).toEqual(['Tunnel Setup\nSee Aga WireGuard Guide.']);
    expect(document.body.textContent).not.toContain('captured-by:');
    expect(document.body.textContent).not.toContain('rb:link/');

    fireEvent.click(screen.getByRole('button', { name: 'Why this matched: Aga WireGuard Runbook' }));
    const explainList = document.getElementById('knowledge-explain-0-0')!;
    expect(explainList).toBeVisible();
    expect(within(explainList).getByText(/None of your words appear in the title or snippet/)).toBeInTheDocument();
  });
});
