import {
  DIRECTORY_CATALOG_PAGE_DEFAULT_LIMIT,
  DIRECTORY_CATALOG_PAGE_MAX_LIMIT,
  DIRECTORY_CATALOG_QUERY_MAX_LENGTH,
  directoryCarriageService,
  parseDirectoryCatalogQuery,
} from '../services/DirectoryCarriageService';
import {
  PRINCIPAL_PAGE_DEFAULT_LIMIT,
  PRINCIPAL_PAGE_MAX_LIMIT,
  PRINCIPAL_QUERY_MAX_LENGTH,
  decodePrincipalCursor,
  encodePrincipalCursor,
  parsePrincipalPageQuery,
  principalService,
} from '../services/PrincipalService';
import { pool } from '../db/connection';

jest.mock('../db/connection', () => ({
  pool: {
    query: jest.fn(),
  },
}));

const mockQuery = pool.query as jest.Mock;

describe('parsePrincipalPageQuery search/status/sort extensions', () => {
  test('returns null page when no paging, search, status, or sort params are passed', () => {
    expect(parsePrincipalPageQuery({})).toEqual({ ok: true, page: null });
    expect(parsePrincipalPageQuery({ includeHidden: 'true', kind: 'human' })).toEqual({ ok: true, page: null });
  });

  test('parses valid q, status, and sort with default limit 50', () => {
    expect(parsePrincipalPageQuery({ q: '  alice_100%  ', status: 'non-active', sort: 'last-seen' })).toEqual({
      ok: true,
      page: {
        limit: PRINCIPAL_PAGE_DEFAULT_LIMIT,
        offset: 0,
        q: 'alice_100%',
        status: 'non-active',
        sort: 'last-seen',
      },
    });
  });

  test('treats empty whitespace q cleanly as search-active default page without filter string', () => {
    expect(parsePrincipalPageQuery({ q: '   ' })).toEqual({
      ok: true,
      page: {
        limit: PRINCIPAL_PAGE_DEFAULT_LIMIT,
        offset: 0,
      },
    });
  });

  test.each([
    [{ q: ['a', 'b'] }, 'q'],
    [{ q: 'x'.repeat(PRINCIPAL_QUERY_MAX_LENGTH + 1) }, 'q'],
    [{ status: 'paused' }, 'status'],
    [{ status: ['active'] }, 'status'],
    [{ sort: 'unknown' }, 'sort'],
    [{ sortBy: 'unknown' }, 'sortBy'],
    [{ sort: 'role', sortBy: 'harness' }, 'sortBy'],
    [{ sortDir: 'sideways' }, 'sortDir'],
    [{ sort: ['handle'] }, 'sort'],
    [{ limit: String(PRINCIPAL_PAGE_MAX_LIMIT + 1) }, 'limit'],
  ])('refuses invalid principal query %j naming field %s', (query, field) => {
    const parsed = parsePrincipalPageQuery(query);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.refusal.field).toBe(field);
  });

  test('refuses cursor when sort is not kind', () => {
    const parsed = parsePrincipalPageQuery({
      sort: 'handle',
      cursor: 'pc1.' + Buffer.from(JSON.stringify({ k: 'human', h: 'alice' }), 'utf8').toString('base64url'),
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.refusal.field).toBe('cursor');
  });
});

describe('parseDirectoryCatalogQuery', () => {
  test('returns null page when no paging or search params are passed', () => {
    expect(parseDirectoryCatalogQuery({})).toEqual({ ok: true, page: null });
  });

  test('parses limit, offset, and trimmed q', () => {
    expect(parseDirectoryCatalogQuery({ limit: '25', offset: '50', q: '  eng%team_1  ' })).toEqual({
      ok: true,
      page: { limit: 25, offset: 50, q: 'eng%team_1' },
    });
    expect(parseDirectoryCatalogQuery({ q: '   ' })).toEqual({
      ok: true,
      page: { limit: DIRECTORY_CATALOG_PAGE_DEFAULT_LIMIT, offset: 0 },
    });
  });

  test.each([
    [{ limit: '0' }, 'limit'],
    [{ limit: String(DIRECTORY_CATALOG_PAGE_MAX_LIMIT + 1) }, 'limit'],
    [{ limit: ['1', '2'] }, 'limit'],
    [{ offset: '-1' }, 'offset'],
    [{ offset: 'abc' }, 'offset'],
    [{ q: ['a'] }, 'q'],
    [{ q: 'x'.repeat(DIRECTORY_CATALOG_QUERY_MAX_LENGTH + 1) }, 'q'],
  ])('refuses invalid catalog query %j naming field %s', (query, field) => {
    const parsed = parseDirectoryCatalogQuery(query);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.refusal.field).toBe(field);
  });
});

describe('SQL visibility & wildcard-escaping invariants in pagePrincipals & pageReferences', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  test('pagePrincipals keeps hidden/group predicates inside SQL WHERE before q/status and escapes wildcards', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'p1', kind: 'human', handle: 'ada_100%', display_name: 'Ada', status: 'disabled', role: 'admin', created_at: '2026-01-01', updated_at: '2026-01-01' }] })
      .mockResolvedValueOnce({ rows: [{ total: 1, before: 0 }] });

    const page = await principalService.pagePrincipals(false, undefined, {
      limit: 50,
      offset: 0,
      q: 'ada_100%',
      status: 'non-active',
      sort: 'handle',
    });

    expect(page.principals).toHaveLength(1);
    expect(page.pagination).toEqual({
      limit: 50,
      offset: 0,
      sort: 'handle',
      sortDir: 'asc',
      returned: 1,
      total: 1,
      hasMore: false,
      nextCursor: null,
    });
    const [selectSql, selectParams] = mockQuery.mock.calls[0];
    const [countSql, countParams] = mockQuery.mock.calls[1];
    for (const sql of [selectSql, countSql]) {
      expect(sql).toContain("COALESCE((metadata->>'internal')::boolean, false) = false");
      expect(sql).toContain("COALESCE((metadata->>'hidden_until_configured')::boolean, false) = false");
      expect(sql).toContain("kind <> 'group'");
      expect(sql).toContain("status <> 'active'");
      expect(sql).toContain("ESCAPE '\\'");
    }
    expect(selectSql).toContain('ORDER BY LOWER(handle), handle, id');
    expect(selectParams).toEqual(['%ada\\_100\\%%', 51]);
    expect(countParams).toEqual(['%ada\\_100\\%%']);
  });

  test('pageReferences returns empty concealed page for unprojected caller without querying rows', async () => {
    const result = await directoryCarriageService.pageReferences(
      { rootSession: false, stewardSessionPrincipalId: null },
      { limit: 25, offset: 0, q: 'engineering' },
    );
    expect(result).toEqual({ references: [], total: 0, hasMore: false, nextOffset: null });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('pageReferences applies steward projection BEFORE q, COUNT(*), LIMIT, and OFFSET and escapes wildcards', async () => {
    const stewardId = '11111111-1111-4111-8111-111111111111';
    mockQuery
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })
      .mockResolvedValueOnce({
        rows: [{
          id: '22222222-2222-4222-8222-222222222222',
          identity_provider_id: '33333333-3333-4333-8333-333333333333',
          external_group_ref: 'cn=eng_100%',
          display_name: 'Eng 100%',
          scim_external_id: null,
          first_seen_at: '2026-01-01T00:00:00Z',
          last_seen_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          member_count: 1,
          sources: ['claim'],
          bound_group_id: null,
          bound_group_name: null,
        }, {
          id: '44444444-4444-4444-8444-444444444444',
          identity_provider_id: '33333333-3333-4333-8333-333333333333',
          external_group_ref: 'cn=eng_100%_2',
          display_name: 'Eng 100% 2',
          scim_external_id: null,
          first_seen_at: '2026-01-01T00:00:00Z',
          last_seen_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          member_count: 1,
          sources: ['claim'],
          bound_group_id: null,
          bound_group_name: null,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ total: 2 }] });

    const page = await directoryCarriageService.pageReferences(
      { rootSession: false, stewardSessionPrincipalId: stewardId },
      { limit: 1, offset: 0, q: '100%_' },
    );

    expect(page.total).toBe(2);
    expect(page.hasMore).toBe(true);
    expect(page.nextOffset).toBe(1);
    expect(page.references).toHaveLength(1);
    const [, selectCall, countCall] = mockQuery.mock.calls;
    expect(selectCall[0]).toContain('WITH projected AS');
    expect(selectCall[0]).toContain("ESCAPE '\\'");
    expect(selectCall[0]).toContain('LIMIT $4 OFFSET $5');
    expect(selectCall[1][2]).toBe('%100\\%\\_%');
    expect(countCall[0]).toContain('WITH projected AS');
    expect(countCall[0]).toContain("ESCAPE '\\'");
    expect(countCall[1][2]).toBe('%100\\%\\_%');
  });
});

describe('active-first ordering and cross-sort keyset cursors in PrincipalService', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  test('encodePrincipalCursor / parsePrincipalPageQuery round-trip all sort modes and reject mismatched sort/status cursors', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const handleCursor = encodePrincipalCursor({ s: 'handle', af: 1, t: 0, h: 'wadera', i: id });
    const parsedHandle = parsePrincipalPageQuery({ sort: 'handle', cursor: handleCursor });
    expect(parsedHandle).toEqual({
      ok: true,
      page: {
        limit: PRINCIPAL_PAGE_DEFAULT_LIMIT,
        offset: 0,
        sort: 'handle',
        cursor: { s: 'handle', af: 1, t: 0, h: 'wadera', i: id },
      },
    });

    const seenCursor = encodePrincipalCursor({
      s: 'last-seen',
      af: 1,
      t: 1,
      ts: null,
      h: 'c3-disabled',
      i: id,
    });
    const parsedSeen = parsePrincipalPageQuery({ sort: 'last-seen', status: 'all', cursor: seenCursor });
    expect(parsedSeen.ok).toBe(true);
    expect(decodePrincipalCursor(seenCursor)).toEqual({
      s: 'last-seen',
      af: 1,
      t: 1,
      ts: null,
      h: 'c3-disabled',
      i: id,
    });

    // Cross-sort or cross-status cursor reuse is refused.
    const wrongSort = parsePrincipalPageQuery({ sort: 'kind', cursor: handleCursor });
    expect(wrongSort.ok).toBe(false);
    if (!wrongSort.ok) expect(wrongSort.refusal.field).toBe('cursor');

    const wrongStatus = parsePrincipalPageQuery({ sort: 'handle', status: 'non-active', cursor: handleCursor });
    expect(wrongStatus.ok).toBe(false);
    if (!wrongStatus.ok) expect(wrongStatus.refusal.field).toBe('cursor');

    // Non-active filter issues af: 0 cursors and rejects af: 1 cursors.
    const nonActiveCursor = encodePrincipalCursor({ s: 'handle', af: 0, t: 0, h: 'c3-01', i: id });
    expect(parsePrincipalPageQuery({ sort: 'handle', status: 'non-active', cursor: nonActiveCursor }).ok).toBe(true);
    expect(parsePrincipalPageQuery({ sort: 'handle', cursor: nonActiveCursor }).ok).toBe(false);
  });

  test('pagePrincipals and listPrincipals prioritize active status before secondary sort across default/all queries', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await principalService.listPrincipals(false, 'human');
    expect(mockQuery.mock.calls[0][0]).toContain("ORDER BY (CASE WHEN status = 'active' THEN 0 ELSE 1 END), kind, handle");

    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          { id: '11111111-1111-4111-8111-111111111111', kind: 'human', handle: 'wadera', display_name: 'Wadera', status: 'active', role: 'user', created_at: '2026-01-01', updated_at: '2026-01-01' },
          { id: '22222222-2222-4222-8222-222222222222', kind: 'human', handle: 'c3-disabled', display_name: 'Test', status: 'disabled', role: 'user', created_at: '2026-01-01', updated_at: '2026-01-01' },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ total: 2, before: 0 }] });

    const page = await principalService.pagePrincipals(false, 'human', {
      limit: 1,
      offset: 0,
      sort: 'handle',
      status: 'all',
    });
    const [selectSql] = mockQuery.mock.calls[0];
    expect(selectSql).toContain("ORDER BY (CASE WHEN status = 'active' THEN 0 ELSE 1 END), LOWER(handle), handle, id");
    expect(page.pagination.hasMore).toBe(true);
    expect(page.pagination.nextCursor).toBeTruthy();
    expect(decodePrincipalCursor(page.pagination.nextCursor!)).toEqual({
      s: 'handle',
      af: 1,
      t: 0,
      h: 'wadera',
      i: '11111111-1111-4111-8111-111111111111',
    });
  });

  test('pagePrincipals emits active->non-active boundary keyset predicate and preserves microsecond last_seen_at in cursor', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id,
            kind: 'human',
            handle: 'walter',
            display_name: 'Walter',
            status: 'active',
            role: 'user',
            created_at: '2026-01-01',
            updated_at: '2026-01-01',
            last_seen_at: new Date('2026-12-03T10:00:00.123Z'),
            cursor_seen_at: '2026-12-03T10:00:00.123456Z',
          },
          {
            id: '44444444-4444-4444-8444-444444444444',
            kind: 'human',
            handle: 'c3-old',
            display_name: 'Old',
            status: 'disabled',
            role: 'user',
            created_at: '2026-01-01',
            updated_at: '2026-01-01',
            last_seen_at: null,
            cursor_seen_at: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ total: 10, before: 3 }] });

    const page = await principalService.pagePrincipals(false, 'human', {
      limit: 1,
      offset: 0,
      sort: 'last-seen',
      cursor: { s: 'last-seen', af: 1, t: 0, ts: '2026-12-03T11:00:00.000001Z', h: 'admin', i: '55555555-5555-4555-8555-555555555555' },
    });
    const [selectSql, selectParams] = mockQuery.mock.calls[0];
    expect(selectSql).toContain("to_char(effective_last_seen_at AT TIME ZONE 'UTC'");
    expect(selectSql).toContain("effective_last_seen_at IS NULL OR effective_last_seen_at < $");
    expect(selectSql).toContain('auth_sessions s WHERE s.principal_id = principals.id');
    expect(selectParams).toContain('2026-12-03T11:00:00.000001Z');
    expect(decodePrincipalCursor(page.pagination.nextCursor!)).toEqual({
      s: 'last-seen',
      af: 1,
      t: 0,
      ts: '2026-12-03T10:00:00.123456Z',
      h: 'walter',
      i: id,
    });
  });

  test('supports sortBy, sortDir, and cursors for role, harness, status, and last-seen asc', async () => {
    const parsed = parsePrincipalPageQuery({ sortBy: 'role', sortDir: 'desc', limit: '10' });
    expect(parsed).toEqual({ ok: true, page: { limit: 10, offset: 0, sort: 'role', sortDir: 'desc' } });

    const roleCursor = encodePrincipalCursor({
      s: 'role',
      d: 'desc',
      af: 1,
      t: 0,
      v: 'member',
      h: 'alice',
      i: '11111111-1111-4111-8111-111111111111',
    });
    expect(parsePrincipalPageQuery({ sort: 'role', sortDir: 'asc', cursor: roleCursor }).ok).toBe(false);
    expect(parsePrincipalPageQuery({ sortBy: 'role', sortDir: 'desc', cursor: roleCursor }).ok).toBe(true);

    const idA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const idB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: idA,
            kind: 'human',
            handle: 'alice',
            display_name: 'Alice',
            status: 'active',
            role: 'admin',
            harness: 'Claude',
            metadata: {},
            last_seen_at: null,
            effective_last_seen_at: '2026-12-04T09:00:00Z',
          },
          {
            id: idB,
            kind: 'human',
            handle: 'bob',
            display_name: 'Bob',
            status: 'active',
            role: null,
            harness: null,
            metadata: {},
            last_seen_at: null,
            effective_last_seen_at: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ total: 2, before: 0 }] });

    const harnessPage = await principalService.pagePrincipals(false, 'human', {
      limit: 1,
      offset: 0,
      sort: 'harness',
      sortDir: 'desc',
    });
    expect(harnessPage.principals[0].lastSeenAt).toBe('2026-12-04T09:00:00.000Z');
    expect(harnessPage.pagination.sortDir).toBe('desc');
    expect(decodePrincipalCursor(harnessPage.pagination.nextCursor!)).toEqual({
      s: 'harness',
      d: 'desc',
      af: 1,
      t: 0,
      v: 'claude',
      h: 'alice',
      i: idA,
    });
    const [harnessSql] = mockQuery.mock.calls[0];
    expect(harnessSql).toContain("NULLIF(LOWER(TRIM(harness)), '') DESC NULLS LAST");
  });
});
