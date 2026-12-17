import {
  stripTrailingSlashes,
  trimMatchingChar,
  stripKnowledgeActionSuffix,
  rewriteKnowledgeActionEndpoint,
} from '../utils/pathNormalization';
import { normalizePathForScope } from '../utils/scopeMap';
import { routeTransportClassFor } from '../utils/transportMap';
import { consentPagePath, oauthIssuer, oauthResourceIdentifier } from '../utils/oauthMetadata';
import { ssoPublicApiUrl } from '../services/identity/ssoRedirectUri';
import { knowledgeStatsUrl } from '../services/KnowledgeContentStatistics';
import { knowledgeDocumentStatusUrl } from '../services/KnowledgeDocumentStatusExecutor';
import { knowledgeDocumentsResolveUrl } from '../services/KnowledgeDocumentsResolveExecutor';
import { knowledgeNotesUrl } from '../services/KnowledgeNotesRelay';
import {
  knowledgeWriteVerbUrl,
  knowledgeDocumentProposeUrl,
  knowledgeMediaProposeUrl,
} from '../services/KnowledgeWriteExecutor';

describe('pathNormalization O(n) helpers (CodeQL js/polynomial-redos 81bc7a7b + siblings)', () => {
  it('stripTrailingSlashes matches legacy /\\/+$/ replace semantics identically', () => {
    const cases = [
      '',
      '/',
      '////',
      '/api/v1/tasks',
      '/api/v1/tasks/',
      '/api/v1/tasks///',
      'https://board.example.test/api/',
      'https://board.example.test/api///',
      '/a///b',
    ];
    for (const s of cases) {
      expect(stripTrailingSlashes(s)).toBe(s.replace(/\/+$/, ''));
    }
    expect(trimMatchingChar('---slug---', '-')).toBe('slug');
    expect(trimMatchingChar('----', '-')).toBe('');
  });

  it('normalizePathForScope and routeTransportClassFor preserve exact canonical routing behavior', () => {
    const cases: Array<[string, string]> = [
      ['', '/'],
      ['/', '/'],
      ['////', '/'],
      ['/Tasks/123/BRIEF/?foo=bar', '/tasks/123/brief'],
      ['/api///mcp//?x=1', '/api/mcp'],
      ['///projects///abc///', '/projects/abc'],
      ['tasks//sub/', 'tasks/sub'],
    ];
    for (const [input, expected] of cases) {
      const legacy = ((input || '/').split('?')[0].replace(/\/{2,}/g, '/').toLowerCase().replace(/\/+$/, '')) || '/';
      expect(expected).toBe(legacy);
      expect(normalizePathForScope(input)).toBe(expected);
    }
    expect(routeTransportClassFor('/MCP//?foo=1')).toBe('mcp');
    expect(routeTransportClassFor('/tools///')).toBe('any');
    expect(routeTransportClassFor('/unknown///')).toBeUndefined();
  });

  it('rewrites Knowledge action endpoints identically and rejects double trailing slashes', () => {
    expect(knowledgeStatsUrl('https://kb.example/sub/knowledge/get')).toBe('https://kb.example/sub/knowledge/stats');
    expect(knowledgeStatsUrl('https://kb.example/sub/knowledge/search/?q=1')).toBe('https://kb.example/sub/knowledge/stats');
    expect(knowledgeStatsUrl('https://kb.example/sub/knowledge/get//')).toBeNull();
    expect(knowledgeStatsUrl('not a url')).toBeNull();

    expect(knowledgeNotesUrl('https://kb.example/knowledge/search/', 'neighbourhood')).toBe('https://kb.example/knowledge/notes/neighbourhood');
    expect(knowledgeDocumentStatusUrl('https://kb.example/v2/get')).toBe('https://kb.example/v2/document/status');
    expect(knowledgeDocumentStatusUrl('https://kb.example/v2/knowledge/search/')).toBe('https://kb.example/v2/knowledge/document/status');
    expect(knowledgeDocumentsResolveUrl('https://kb.example/search/')).toBe('https://kb.example/documents/resolve');
    expect(knowledgeDocumentsResolveUrl('https://kb.example/v2/knowledge/get')).toBe('https://kb.example/v2/knowledge/documents/resolve');
    expect(stripKnowledgeActionSuffix('/a/get//', '')).toBeNull();
    expect(rewriteKnowledgeActionEndpoint('https://kb.example/other', 'stats')).toBeNull();
  });

  it('preserves OAuth, SSO, and KnowledgeWrite URL helper outputs', () => {
    expect(consentPagePath({ RELAYHALL_DASHBOARD_BASE_PATH: ' /dash/// ' })).toBe('/dash/oauth/consent');
    expect(oauthIssuer('https://board.example/api///')).toBe('https://board.example/api');
    expect(oauthResourceIdentifier('https://board.example/api///')).toBe('https://board.example/api/mcp');
    expect(ssoPublicApiUrl({ RELAYHALL_PUBLIC_API_URL: 'https://board.example/api//' })).toBe('https://board.example/api');
    expect(knowledgeWriteVerbUrl('https://kb.example/v1///', 'propose')).toBe('https://kb.example/v1/propose');
    expect(knowledgeDocumentProposeUrl('https://kb.example/v1/')).toBe('https://kb.example/v1/document/propose');
    expect(knowledgeMediaProposeUrl('https://kb.example/v1/')).toBe('https://kb.example/v1/media/propose');
  });

  it('handles 200,000-char adversarial ReDoS slash & knowledge-path payloads in linear sub-1000ms time', () => {
    const slashAttack = '/a' + '/'.repeat(200_000) + 'b';
    const trailingSlashAttack = '/tasks' + '/'.repeat(200_000);
    const kbAttack = 'https://kb.example/' + 'a/'.repeat(50_000) + 'other';

    const t0 = performance.now();
    expect(stripTrailingSlashes(slashAttack)).toBe(slashAttack);
    expect(stripTrailingSlashes(trailingSlashAttack)).toBe('/tasks');
    expect(normalizePathForScope(slashAttack)).toBe('/a/b');
    expect(normalizePathForScope(trailingSlashAttack)).toBe('/tasks');
    expect(routeTransportClassFor(trailingSlashAttack)).toBe('any');
    expect(knowledgeStatsUrl(kbAttack)).toBeNull();
    expect(knowledgeDocumentStatusUrl(kbAttack)).toBeNull();
    expect(knowledgeDocumentsResolveUrl(kbAttack)).toBeNull();
    expect(knowledgeNotesUrl(kbAttack, 'links')).toBeNull();
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(1000);
  });
});
