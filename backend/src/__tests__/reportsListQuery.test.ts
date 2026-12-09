/**
 * reportsListQuery.test.ts — reports hardening item 1 (task c655d243):
 * GET /reports updated_since filter (ISO8601, inclusive) and explicit
 * sort=updated_at|created_at with a stable id tiebreak. The legacy
 * pinned-first ordering stays the default.
 */
import express, { Request } from 'express';

jest.mock('../services/ReportManager', () => {
  const actual = jest.requireActual('../services/ReportManager');
  return {
    ...actual,
    reportManager: {
      list: jest.fn(),
      getById: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  };
});

import reportsRoutes from '../routes/reports';
import { reportManager } from '../services/ReportManager';
import * as reportVisibility from '../services/ReportVisibility';

const manager = reportManager as jest.Mocked<typeof reportManager>;
const { ReportManager } = jest.requireActual('../services/ReportManager');

function fakePool() {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  return {
    queries,
    query: jest.fn(async (text: string, params?: unknown[]) => {
      queries.push({ text, params: params ?? [] });
      if (/COUNT\(\*\)/i.test(text)) return { rows: [{ total: '0' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }),
  };
}

async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res, next) => { (req as Request & { userId?: string }).userId = 'service_account'; next(); });
  app.use('/reports', reportsRoutes);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('not listening');
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  }
}

describe('ReportManager.list query building (updated_since + sort)', () => {
  it('keeps the legacy pinned-first ordering and no updated_at filter by default', async () => {
    const pool = fakePool();
    await new ReportManager(pool as never).list({});
    const dataQuery = pool.queries[1].text;
    expect(dataQuery).toContain('ORDER BY r.pinned DESC, r.created_at DESC');
    expect(dataQuery).not.toContain('updated_at >=');
  });

  it('adds an inclusive updated_at >= condition for updated_since', async () => {
    const pool = fakePool();
    const since = '2026-07-01T00:00:00Z';
    await new ReportManager(pool as never).list({ updated_since: since });
    const countQuery = pool.queries[0];
    const dataQuery = pool.queries[1];
    expect(countQuery.text).toContain('r.updated_at >= $1::timestamptz');
    expect(countQuery.params).toEqual([since]);
    expect(dataQuery.text).toContain('r.updated_at >= $1::timestamptz');
    expect(dataQuery.params.slice(0, 1)).toEqual([since]);
  });

  it('sorts by updated_at with a stable id tiebreak in the same direction', async () => {
    const pool = fakePool();
    await new ReportManager(pool as never).list({ sort: 'updated_at', order: 'asc' });
    expect(pool.queries[1].text).toContain('ORDER BY r.updated_at ASC, r.id ASC');
  });

  it('defaults explicit sort direction to DESC', async () => {
    const pool = fakePool();
    await new ReportManager(pool as never).list({ sort: 'created_at' });
    expect(pool.queries[1].text).toContain('ORDER BY r.created_at DESC, r.id DESC');
  });

  it('combines updated_since with other filters using correct parameter order', async () => {
    const pool = fakePool();
    await new ReportManager(pool as never).list({ q: 'needle', updated_since: '2026-07-01T00:00:00Z', sort: 'updated_at', order: 'asc' });
    const countQuery = pool.queries[0];
    // The text search binds the LAST filter parameter (row 2086755), so the
    // narrowed read can drop it whole; every placeholder still has its value.
    expect(countQuery.text).toContain('r.updated_at >= $1::timestamptz');
    expect(countQuery.text).toContain('(r.title ILIKE $2 OR r.content ILIKE $2)');
    expect(countQuery.params).toEqual(['2026-07-01T00:00:00Z', '%needle%']);
  });
});

describe('ReportManager.list with the in-query visibility (E1191)', () => {
  it('evaluates the filters and the conjunct once, in one statement on the executor, reading no candidates', async () => {
    const pool = fakePool();
    const executor = {
      queries: [] as Array<{ text: string; params: unknown[] }>,
      query: jest.fn(async (text: string, params?: unknown[]) => {
        executor.queries.push({ text, params: params ?? [] });
        return { rows: [
          { list_total_count: '12', id: 'r1', title: 'One' },
          { list_total_count: '12', id: 'r2', title: 'Two' },
        ] };
      }),
    };
    const conjunct = jest.fn((params: unknown[]) => { params.push('vis-param'); return `(r.visible_marker = $${params.length})`; });
    const result = await new ReportManager(pool as never).list({ tags: ['t'], q: 'needle', limit: 5, offset: 10 }, { conjunct, executor });
    expect(pool.queries).toHaveLength(0);
    expect(executor.queries).toHaveLength(1);
    const [statement] = executor.queries;
    // The predicate appears ONCE: in `matched`, which the total and the page read.
    expect(statement.text.split('r.tags @> $1::text[]')).toHaveLength(2);
    expect(statement.text.split('(r.title ILIKE $2 OR r.content ILIKE $2)')).toHaveLength(2);
    expect(statement.text.split('(r.visible_marker = $3)')).toHaveLength(2);
    expect(statement.text).toContain('WITH matched AS MATERIALIZED');
    expect(statement.text).toContain('SELECT COUNT(*) AS total FROM matched');
    expect(statement.text).toContain('LIMIT $4 OFFSET $5');
    expect(statement.text).not.toContain('ANY(');
    expect(statement.params).toEqual([['t'], '%needle%', 'vis-param', 5, 10]);
    expect(result.total).toBe(12);
    expect(result.hasMore).toBe(false);
    expect(result.reports.map((row: { id: string }) => row.id)).toEqual(['r1', 'r2']);
  });

  it('a page past the end still answers the total (the NULL page row is dropped)', async () => {
    const executor = { query: jest.fn(async () => ({ rows: [{ list_total_count: '3', id: null }] })) };
    const result = await new ReportManager(fakePool() as never).list({ limit: 10, offset: 40 }, { conjunct: () => 'TRUE', executor });
    expect(result).toEqual({ reports: [], total: 3, hasMore: false });
  });

  it('fields=summary selects every column but the body, read from the catalogue once', async () => {
    const seen: string[] = [];
    const pool = {
      query: jest.fn(async (text: string) => {
        seen.push(text);
        if (text.includes('information_schema.columns')) {
          return { rows: [{ column_name: 'id' }, { column_name: 'title' }, { column_name: 'summary' }] };
        }
        if (/COUNT\(\*\)/.test(text)) return { rows: [{ total: '1' }] };
        return { rows: [{ id: 'r1', title: 'T', summary: 'S' }] };
      }),
    };
    const mgr = new ReportManager(pool as never);
    const first = await mgr.list({ fields: 'summary' });
    await mgr.list({ fields: 'summary' });
    expect(seen.filter((text) => text.includes('information_schema.columns'))).toHaveLength(1);
    const page = seen.find((text) => text.includes('LIMIT'))!;
    expect(page).toContain('SELECT r."id", r."title", r."summary", p.name as project_name');
    expect(page).not.toContain('r.*');
    expect(first.reports[0]).not.toHaveProperty('content');
    expect(first.reports[0]).toMatchObject({ id: 'r1', title: 'T', summary: 'S' });
    // Without it the list keeps the whole row.
    await mgr.list({});
    expect(seen[seen.length - 1]).toContain('SELECT r.*');
  });
});

describe('GET /reports route validation (updated_since + sort)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    manager.list.mockResolvedValue({ reports: [], total: 0, hasMore: false });
  });

  it('rejects a non-ISO updated_since with 400 INVALID_UPDATED_SINCE', async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/reports?updated_since=not-a-date`);
      expect(res.status).toBe(400);
      const body = await res.json() as { code: string };
      expect(body.code).toBe('INVALID_UPDATED_SINCE');
      expect(manager.list).not.toHaveBeenCalled();
    });
  });

  it('rejects unknown sort and order values with 400', async () => {
    await withServer(async base => {
      const badSort = await fetch(`${base}/reports?sort=title`);
      expect(badSort.status).toBe(400);
      expect(((await badSort.json()) as { code: string }).code).toBe('INVALID_SORT');
      const badOrder = await fetch(`${base}/reports?sort=updated_at&order=sideways`);
      expect(badOrder.status).toBe(400);
      expect(((await badOrder.json()) as { code: string }).code).toBe('INVALID_ORDER');
      expect(manager.list).not.toHaveBeenCalled();
    });
  });

  it('passes valid updated_since/sort/order through to the manager', async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/reports?updated_since=2026-07-01T00:00:00Z&sort=updated_at&order=asc`);
      expect(res.status).toBe(200);
      expect(manager.list).toHaveBeenCalledWith(expect.objectContaining({
        updated_since: '2026-07-01T00:00:00Z',
        sort: 'updated_at',
        order: 'asc',
      }), expect.objectContaining({ conjunct: expect.any(Function) }));
    });
  });

  it('keeps the default list call shape when the new params are absent', async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/reports`);
      expect(res.status).toBe(200);
      expect(manager.list).toHaveBeenCalledWith(expect.objectContaining({
        updated_since: undefined, sort: undefined, order: undefined,
      }), expect.objectContaining({ conjunct: expect.any(Function) }));
    });
  });
});


describe('visibility before report pagination', () => {
  it('counts and pages only readable ids, including rows beyond a hidden first page', async () => {
    const candidates = Array.from({ length: 35 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      auto_promoted: index % 2 === 0,
      source_task_id: null,
      source_outpost_visibility_tier: null,
    }));
    const visible = candidates.slice(15); // Entire first source page hidden.
    const queries: Array<{ text: string; params: any[] }> = [];
    const pool = { query: jest.fn(async (text: string, params: any[] = []) => {
      // Capture values now; the manager adds its visibility binding later.
      queries.push({ text, params: [...params] });
      if (text.includes('COUNT(*)')) return { rows: [{ total: String(visible.length) }] };
      if (text.includes('LIMIT')) {
        const allowed = new Set(params[params.length - 3]);
        const [limit, offset] = params.slice(-2);
        return { rows: candidates.filter(row => allowed.has(row.id)).slice(offset, offset + limit) };
      }
      return { rows: candidates };
    }) };
    const narrow = jest.fn(async () => visible);
    const mgr = new ReportManager(pool as never);
    const first = await mgr.list({ limit: 10, tags: ['selected'] }, narrow);
    expect(first.reports.map((row: { id: string }) => row.id)).toEqual(visible.slice(0, 10).map(row => row.id));
    expect(first.total).toBe(20);
    expect(first.hasMore).toBe(true);
    expect(narrow).toHaveBeenCalledWith(candidates);
    expect(queries[0].text).not.toContain('r.*');
    expect(queries[0].text).toContain('r.tags @> $1::text[]');
    expect(queries[0].params).toEqual([['selected']]);
    for (const query of queries.slice(1)) {
      expect(query.text).toContain('r.id = ANY($2::uuid[])');
      expect(query.params[1]).toEqual(visible.map(row => row.id));
    }
    expect(queries[2].text).toContain('ORDER BY r.pinned DESC, r.created_at DESC, r.id DESC');
    const last = await mgr.list({ limit: 10, offset: 10 }, narrow);
    expect(last.reports.map((row: { id: string }) => row.id)).toEqual(visible.slice(10).map(row => row.id));
    expect(last.hasMore).toBe(false);
  });

  it('binds an empty allowlist when every matching report is hidden', async () => {
    const pool = fakePool();
    const narrow = jest.fn(async () => []);
    const result = await new ReportManager(pool as never).list({}, narrow);
    expect(result).toEqual({ reports: [], total: 0, hasMore: false });
    expect(pool.queries[1].text).toContain('r.id = ANY($1::uuid[])');
    expect(pool.queries[1].params).toEqual([[]]);
  });

  it('hands the manager the in-query visibility (E1191) and returns the visible total and next page', async () => {
    const rows = [{ id: 'allowed' }];
    const filter = jest.spyOn(reportVisibility, 'filterVisibleReports').mockResolvedValue([rows[0]]);
    manager.list.mockImplementationOnce(async (_opts, visibility) => {
      // The list's visibility is a conjunct of its COUNT and page, run on the
      // read-only JIT-off executor; nothing authorizes candidates in Node.
      expect(typeof visibility).toBe('object');
      const inQuery = visibility as { conjunct: (params: unknown[]) => string; executor: unknown };
      expect(inQuery.executor).toBe(reportVisibility.reportRead);
      const params: unknown[] = ['earlier filter'];
      const sql = inQuery.conjunct(params);
      expect(sql).toMatch(/^\(r\.id IN \(SELECT r\.id FROM reports r/);
      expect(params[0]).toBe('earlier filter');
      return { reports: [rows[0]] as never, total: 123, hasMore: true };
    });
    try {
      await withServer(async base => {
        const res = await fetch(`${base}/reports?limit=10&offset=10`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, reports: [rows[0]], total: 123, hasMore: true });
      });
      // Once: the recheck of the fetched page only.
      expect(filter).toHaveBeenCalledTimes(1);
    } finally {
      filter.mockRestore();
    }
  });
  it('excludes content that became private after the count/page decision without rewriting the earlier total', async () => {
    const fetched = { id: 'changed', visibility: 'private', content: 'new private content' };
    const filter = jest.spyOn(reportVisibility, 'filterVisibleReports').mockResolvedValueOnce([]);
    manager.list.mockImplementationOnce(async () => ({ reports: [fetched] as never, total: 1, hasMore: false }));
    try {
      await withServer(async base => {
        const res = await fetch(`${base}/reports`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, reports: [], total: 1, hasMore: false });
      });
      expect(filter).toHaveBeenNthCalledWith(1, expect.anything(), [fetched]);
    } finally { filter.mockRestore(); }
  });

  it('fields=summary reaches the manager; any other value is refused', async () => {
    await withServer(async base => {
      expect((await fetch(`${base}/reports?fields=summary`)).status).toBe(200);
      expect(manager.list).toHaveBeenCalledWith(expect.objectContaining({ fields: 'summary' }), expect.anything());
      const bad = await fetch(`${base}/reports?fields=content`);
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { code: string }).code).toBe('INVALID_FIELDS');
    });
  });

});
