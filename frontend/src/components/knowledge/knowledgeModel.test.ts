import { describe, expect, test } from 'vitest';
import {
  classifyKnowledgeFailure,
  compartmentLabel,
  compartmentText,
  explainHit,
  interleaveKnowledgeGroups,
  type KnowledgeCoverage,
  type KnowledgeGroup,
} from './knowledgeModel';

const BASE_COVERAGE: KnowledgeCoverage = {
  consulted: ['s1'],
  answered: ['s1'],
  timedOut: [],
  unavailable: [],
  refusedBySource: [],
  refusedByPolicy: [],
  skipped: [],
  truncatedResults: [],
  invalidResults: [],
};

describe('knowledgeModel (E1163)', () => {
  test('compartmentLabel omits raw UUID when label exists and falls back to id otherwise', () => {
    const uuid = '44444444-4444-4444-8444-444444444444';
    expect(compartmentText({ id: uuid, label: 'Shared' })).toBe(`Shared (${uuid})`);
    expect(compartmentLabel({ id: uuid, label: 'Shared' })).toBe('Shared');
    expect(compartmentLabel({ id: uuid })).toBe(uuid);
    expect(compartmentLabel('plain')).toBe('plain');
    expect(compartmentLabel(undefined)).toBe('');
  });

  test('interleaveKnowledgeGroups interleaves strictly by per-source rank without cross-source reranking', () => {
    const groups: KnowledgeGroup[] = [
      {
        sourceId: 's1',
        sourceSlug: 's1',
        results: [
          { handle: 's1-1', title: 'S1-1', snippet: '', contentKind: 'docs', compartment: 'shared', score: 0.1 },
          { handle: 's1-2', title: 'S1-2', snippet: '', contentKind: 'docs', compartment: 'shared', score: 0.05 },
        ],
      },
      {
        sourceId: 's2',
        sourceSlug: 's2',
        results: [
          { handle: 's2-1', title: 'S2-1', snippet: '', contentKind: 'docs', compartment: 'shared', score: 0.99 },
        ],
      },
    ];
    expect(interleaveKnowledgeGroups(groups).map((x) => `${x.hit.handle}@${x.rankIndex + 1}`)).toEqual([
      's1-1@1',
      's2-1@1',
      's1-2@2',
    ]);
  });

  test('explainHit uses honest source fusion scale when sourceScore and sourceScoreMax > 0 are present', () => {
    const rows = explainHit({
      hit: {
        handle: 'kh.1',
        title: 'Fusion note',
        snippet: 'fusion',
        contentKind: 'docs', compartment: 'shared',
        score: 0.02,
        explain: {
          retrievers: ['lexical'],
          sourceScore: 0.02,
          sourceScoreMax: 0.04,
          scoreKind: 'kf-weighted-rrf',
        },
      },
      rank: 1,
      groupSize: 1,
      sourceId: 's1',
      sourceLabel: 'Team notes',
      coverage: BASE_COVERAGE,
      query: 'fusion',
      formatInstant: (v) => v,
    });
    const scoreRow = rows.find((r) => r.term === 'Score');
    expect(scoreRow?.detail).toBe(
      "0.02 of 0.04 max (50% on this source's fusion scale — see Rating below; not a 0–100% scale). The core never reranks across sources."
    );
  });

  test('explainHit keeps 0..1 fallback when sourceScoreMax is absent', () => {
    const rows = explainHit({
      hit: {
        handle: 'kh.2',
        title: 'Legacy note',
        snippet: 'legacy',
        contentKind: 'docs', compartment: 'shared',
        score: 0.82,
      },
      rank: 1,
      groupSize: 1,
      sourceId: 's1',
      sourceLabel: 'Team notes',
      coverage: BASE_COVERAGE,
      query: 'legacy',
      formatInstant: (v) => v,
    });
    const scoreRow = rows.find((r) => r.term === 'Score');
    expect(scoreRow?.detail).toBe(
      '0.82 of 1.00, as the source ranked it. The core keeps every score between 0 and 1 and never reranks across sources.'
    );
  });

  test('F14: AUTHORIZATION_UNAVAILABLE (503) reports unavailable right now; coded 400 outside REQUEST_CODES hides Retry', () => {
    const authDown = classifyKnowledgeFailure(
      503,
      { success: false, code: 'AUTHORIZATION_UNAVAILABLE', message: 'PDP unreachable' },
      'search',
    );
    expect(authDown).toEqual({
      kind: 'unavailable',
      text: 'The knowledge service is unavailable right now. Try again.',
      retry: true,
    });

    const codedBadRequest = classifyKnowledgeFailure(
      400,
      { success: false, code: 'UNLISTED_VALIDATION_ERROR', message: 'Invalid date range.' },
      'search',
    );
    expect(codedBadRequest).toEqual({
      kind: 'request',
      text: 'Invalid date range.',
      retry: false,
    });
  });
});

describe('classifyKnowledgeFailure (card 1fd5de08 subtask 2085695)', () => {
  test('maps 503 AUTHORIZATION_UNAVAILABLE to unavailable right now with Retry', () => {
    const searchFail = classifyKnowledgeFailure(503, { success: false, code: 'AUTHORIZATION_UNAVAILABLE', message: 'Authorization could not be evaluated' }, 'search');
    expect(searchFail).toEqual({ kind: 'unavailable', text: 'The knowledge service is unavailable right now. Try again.', retry: true });
    const readFail = classifyKnowledgeFailure(503, { success: false, code: 'AUTHORIZATION_UNAVAILABLE' }, 'read');
    expect(readFail).toEqual({ kind: 'unavailable', text: 'The source is unavailable right now. Try again.', retry: true });
  });

  test('treats coded 400 and 422 outside REQUEST_CODES as non-retryable request refusals', () => {
    const coded400 = classifyKnowledgeFailure(400, { success: false, code: 'UNLISTED_INPUT_CODE', message: 'Invalid search filter payload.' }, 'search');
    expect(coded400).toEqual({ kind: 'request', text: 'Invalid search filter payload.', retry: false });
    const coded422 = classifyKnowledgeFailure(422, { success: false, code: 'UNLISTED_FIELD_ERROR', error: 'Unprocessable knowledge input.' }, 'read');
    expect(coded422).toEqual({ kind: 'request', text: 'Unprocessable knowledge input.', retry: false });
  });
});
