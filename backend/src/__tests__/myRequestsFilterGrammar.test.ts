/**
 * My requests (design v0.2 section 3.1; card aa3f2a58, slice S1): the grammar
 * of `GET /approvals?view=mine`. Every value outside it is refused (the route
 * answers 400 APPROVAL_FILTER_INVALID), never read as a wider list; the cursor
 * is opaque and only a keyset. Pure: no database.
 */
import {
  decodeMyRequestsCursor, encodeMyRequestsCursor, parseMyRequestsQuery, MY_REQUEST_LIMIT_DEFAULT, MY_REQUEST_QUERY_KEYS,
} from '../services/MyRequestsService';

const ID = '3f2a58aa-3b2f-4735-a353-b0a99a234c6b';

describe('view=mine grammar', () => {
  it('defaults: status open, limit 50, no other filter', () => {
    expect(parseMyRequestsQuery({ view: 'mine' })).toEqual({ ok: true, query: { status: 'open', limit: MY_REQUEST_LIMIT_DEFAULT, cursor: null } });
  });

  it('admits every documented value', () => {
    for (const status of ['open', 'pending', 'approved', 'collected', 'denied', 'lapsed', 'fulfilled', 'all']) {
      expect(parseMyRequestsQuery({ view: 'mine', status }).ok).toBe(true);
    }
    for (const kind of ['agent-mint', 'grant', 'credential', 'authority-edit', 'change']) {
      expect(parseMyRequestsQuery({ view: 'mine', kind }).ok).toBe(true);
    }
    for (const filedBy of ['me', 'connectors', 'agents', ID, ID.toUpperCase()]) {
      expect(parseMyRequestsQuery({ view: 'mine', filedBy }).ok).toBe(true);
    }
    expect(parseMyRequestsQuery({ view: 'mine', needs: 'someone-else' }).ok).toBe(true);
    expect(parseMyRequestsQuery({ view: 'mine', needs: 'me', status: 'pending' }).ok).toBe(true);
    expect(parseMyRequestsQuery({ view: 'mine', targetType: 'warrant.create', kind: 'change' }).ok).toBe(true);
    expect(parseMyRequestsQuery({ view: 'mine', limit: '1' }).ok).toBe(true);
    expect(parseMyRequestsQuery({ view: 'mine', limit: '100' }).ok).toBe(true);
  });

  it('refuses every value outside the grammar', () => {
    const bad: Array<Record<string, unknown>> = [
      { status: 'decided' }, { status: 'Pending' }, { status: '' }, { status: ['pending', 'all'] },
      { kind: 'skill-publish' }, { kind: 'hold' }, { kind: ['grant'] },
      { targetType: 'nope' }, { targetType: 'identity.role', kind: 'grant' },
      { filedBy: 'everyone' }, { filedBy: 'not-a-uuid' }, { filedBy: `${ID}x` }, { filedBy: { principalId: ID } },
      { needs: 'everyone' }, { needs: 'me', status: 'approved' }, { needs: 'someone-else', status: 'lapsed' },
      { limit: '0' }, { limit: '101' }, { limit: '1.5' }, { limit: '-1' }, { limit: '01' }, { limit: '' }, { limit: ['5'] },
      { cursor: '' }, { cursor: 'abc' }, { cursor: '%%%' }, { cursor: Buffer.from('2026-12-05T00:00:00Z|x').toString('base64url') },
      { cursor: Buffer.from(`yesterday|${ID}`).toString('base64url') },
      { group: 'shared' }, { scope: 'subtree' }, { requesterPrincipalId: ID }, { admin: 'true' },
    ];
    for (const extra of bad) {
      const parsed = parseMyRequestsQuery({ view: 'mine', ...extra });
      expect([extra, parsed.ok]).toEqual([extra, false]);
    }
  });

  it('the documented query keys are exactly these', () => {
    expect([...MY_REQUEST_QUERY_KEYS]).toEqual(['view', 'status', 'kind', 'targetType', 'filedBy', 'needs', 'limit', 'cursor']);
  });

  it('a cursor round-trips to its keyset and nothing else', () => {
    const at = '2026-12-05T23:25:01.123456Z';
    const cursor = encodeMyRequestsCursor(at, ID.toUpperCase());
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeMyRequestsCursor(cursor)).toEqual({ at, id: ID });
    expect(parseMyRequestsQuery({ view: 'mine', cursor })).toEqual({ ok: true, query: { status: 'open', limit: 50, cursor: { at, id: ID } } });
    expect(decodeMyRequestsCursor(Buffer.from(`${at}|${ID}|${ID}`).toString('base64url'))).toBeNull();
  });
});
