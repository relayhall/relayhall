const mockPoolQuery = jest.fn();
const mockAuthorizeRoute = jest.fn();
const mockAuthorizedIds = jest.fn();
const mockListScope = jest.fn();
const mockJudgeBlueprintDocument = jest.fn();

jest.mock('../db/connection', () => ({
  pool: { query: (...args: any[]) => mockPoolQuery(...args), connect: jest.fn() },
}));

jest.mock('../services/AuthorizationService', () => ({
  authorizationService: { authorizeRoute: (...args: any[]) => mockAuthorizeRoute(...args) },
}));

jest.mock('../services/AuthorizationRepository', () => ({
  authorizationRepository: {
    authorizedIds: (...args: any[]) => mockAuthorizedIds(...args),
    listScope: (...args: any[]) => mockListScope(...args),
  },
}));

jest.mock('../services/ExecutionDriftService', () => ({
  executionDriftService: { judgeBlueprintDocument: (...args: any[]) => mockJudgeBlueprintDocument(...args) },
}));

import { BlueprintRegistryService, type BlueprintReader } from '../services/BlueprintRegistryService';

const SAMPLE_DOC = {
  schemaVersion: 'rh.blueprint/1.0',
  blueprint: { key: 'incident-drill', version: 1, name: 'Incident Drill', summary: 'Runbook', tags: ['ops'] },
  target: { mode: 'new-project', project: 'Drill' },
  parameters: [],
  references: [],
  phases: [{ key: 'p1', name: 'Phase 1', tasks: [] }],
  tasks: [],
  humanGates: [],
  reports: [],
  dependencies: [],
};

const READER: BlueprintReader = {
  actor: { principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', role: 'user', scopes: ['blueprints:read', 'blueprints:use'] } as any,
  audit: { actorType: 'human', actorId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } as any,
  rootSession: false,
};

const USE_ONLY_READER: BlueprintReader = {
  actor: { principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', role: 'user', scopes: ['blueprints:use'] } as any,
  audit: { actorType: 'human', actorId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } as any,
  rootSession: false,
};

function installSqlRouter(cfg: {
  blueprintRows?: Record<string, any>;
  versionRows?: Record<string, any>;
  ownerRows?: Record<string, any>;
  publishedListRows?: any[];
  draftListRows?: any[];
}) {
  mockPoolQuery.mockImplementation(async (sql: string, params: any[] = []) => {
    if (sql.includes('FROM principals bp_owner')) {
      const id = String(params[0]);
      const row = cfg.ownerRows?.[id];
      return { rows: row ? [row] : [] };
    }
    if (sql.includes('FROM blueprint_instantiations bi') && sql.includes('COUNT(*)::int AS count')) {
      return { rows: [{ count: 0 }] };
    }
    if (sql.includes('SELECT b.* FROM')) {
      const keyOrId = String(params[0]);
      const row = cfg.blueprintRows?.[keyOrId];
      return { rows: row ? [row] : [] };
    }
    if (sql.includes('FROM blueprint_versions WHERE id=$1')) {
      const verId = String(params[0]);
      const row = cfg.versionRows?.[verId];
      return { rows: row ? [row] : [] };
    }
    if (sql.includes('WHERE b.published_version_id IS NULL')) {
      return { rows: cfg.draftListRows ?? [] };
    }
    if (sql.includes("v.status='published'")) {
      return { rows: cfg.publishedListRows ?? [] };
    }
    return { rows: [] };
  });
}

describe('RELAYHAL-56 BlueprintRegistryService ownerDisplayName & ownerKind resolution', () => {
  const registry = new BlueprintRegistryService({ limit: 102400 } as any);

  beforeEach(() => {
    jest.clearAllMocks();
    mockListScope.mockReturnValue({ from: 'blueprints b', render: () => ({ sql: 'TRUE', params: [] }) });
    mockAuthorizedIds.mockResolvedValue(new Set());
    mockJudgeBlueprintDocument.mockResolvedValue([]);
    mockAuthorizeRoute.mockImplementation((actor: any, scope: string) => ({
      allowed: Array.isArray(actor?.scopes) && actor.scopes.includes(scope),
    }));
  });

  test('get() resolves human displayName for non-admin blueprints:read viewer', async () => {
    const ownerId = '15e4255b-1111-4111-8111-111111111111';
    installSqlRouter({
      blueprintRows: { 'bp-1': { id: 'bp-1', key: 'incident-drill', owner_principal_id: ownerId, published_version_id: 'ver-1' } },
      versionRows: { 'ver-1': { id: 'ver-1', version: 1, status: 'published', status_note: null, content_sha256: 'c1', identity_sha256: 'i1', author_principal_id: ownerId, document: SAMPLE_DOC } },
      ownerRows: { [ownerId]: { owner_kind: 'human', owner_display_name: 'Ada Lovelace' } },
    });

    const detail = await registry.get('bp-1', READER);
    expect(detail.ownerPrincipalId).toBe(ownerId);
    expect(detail.ownerKind).toBe('human');
    expect(detail.ownerDisplayName).toBe('Ada Lovelace');
    expect(detail.projection).toBe('read');

    const ownerSql = mockPoolQuery.mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('FROM principals bp_owner'));
    expect(ownerSql).toBeTruthy();
    expect(ownerSql![0]).toContain("COALESCE(NULLIF(BTRIM(bp_owner_group.name), ''), NULLIF(BTRIM(bp_owner.display_name), ''), bp_owner.handle)");
    expect(ownerSql![1]).toEqual([ownerId]);
  });

  test('get() resolves group ownerName with ownerKind=group and returns null/null when unowned', async () => {
    const groupId = '22222222-2222-4222-8222-222222222222';
    installSqlRouter({
      blueprintRows: {
        'bp-g': { id: 'bp-g', key: 'group-bp', owner_principal_id: groupId, published_version_id: 'ver-g' },
        'bp-n': { id: 'bp-n', key: 'unowned-bp', owner_principal_id: null, published_version_id: 'ver-n' },
      },
      versionRows: {
        'ver-g': { id: 'ver-g', version: 1, status: 'published', status_note: null, content_sha256: 'c2', identity_sha256: 'i2', author_principal_id: groupId, document: SAMPLE_DOC },
        'ver-n': { id: 'ver-n', version: 1, status: 'published', status_note: null, content_sha256: 'c3', identity_sha256: 'i3', author_principal_id: null, document: SAMPLE_DOC },
      },
      ownerRows: { [groupId]: { owner_kind: 'group', owner_display_name: 'Platform Crew' } },
    });

    const groupDetail = await registry.get('bp-g', READER);
    expect(groupDetail.ownerKind).toBe('group');
    expect(groupDetail.ownerDisplayName).toBe('Platform Crew');

    const unownedDetail = await registry.get('bp-n', READER);
    expect(unownedDetail.ownerPrincipalId).toBeNull();
    expect(unownedDetail.ownerKind).toBeNull();
    expect(unownedDetail.ownerDisplayName).toBeNull();
  });

  test('get() and list() omit ownerPrincipalId, ownerDisplayName, and ownerKind for blueprints:use-only callers', async () => {
    const ownerId = '15e4255b-1111-4111-8111-111111111111';
    installSqlRouter({
      blueprintRows: { 'bp-1': { id: 'bp-1', key: 'incident-drill', owner_principal_id: ownerId, published_version_id: 'ver-1' } },
      versionRows: { 'ver-1': { id: 'ver-1', version: 1, status: 'published', status_note: null, content_sha256: 'c1', identity_sha256: 'i1', author_principal_id: ownerId, document: SAMPLE_DOC } },
      ownerRows: { [ownerId]: { owner_kind: 'human', owner_display_name: 'Ada Lovelace' } },
      publishedListRows: [{ id: 'bp-1', key: 'incident-drill', published_version_id: 'ver-1', owner_principal_id: ownerId, owner_kind: 'human', owner_display_name: 'Ada Lovelace', version: 1, status: 'published', author_principal_id: ownerId, document: SAMPLE_DOC, instantiation_count: 0 }],
    });

    const detail = await registry.get('bp-1', USE_ONLY_READER);
    expect(detail.projection).toBe('use');
    expect(detail.ownerPrincipalId).toBeUndefined();
    expect(detail.ownerDisplayName).toBeUndefined();
    expect(detail.ownerKind).toBeUndefined();

    const listRes = await registry.list(USE_ONLY_READER);
    expect(listRes).toHaveLength(1);
    expect(listRes[0].projection).toBe('use');
    expect(listRes[0].ownerPrincipalId).toBeUndefined();
    expect(listRes[0].ownerDisplayName).toBeUndefined();
    expect(listRes[0].ownerKind).toBeUndefined();
    expect(mockPoolQuery.mock.calls.some((c) => typeof c[0] === 'string' && c[0].includes('LEFT JOIN principals bp_owner'))).toBe(false);
  });

  test('list() resolves ownerDisplayName and ownerKind on both published and draft blueprints when read=true', async () => {
    const readWriteCaller: BlueprintReader = {
      actor: { principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', role: 'user', scopes: ['blueprints:read', 'blueprints:write'] } as any,
      audit: READER.audit,
      rootSession: false,
    };
    installSqlRouter({
      publishedListRows: [
        {
          id: 'bp-1',
          key: 'alpha',
          published_version_id: 'v1',
          owner_principal_id: '15e4255b-1111-4111-8111-111111111111',
          owner_kind: 'human',
          owner_display_name: '  alice_handle  ',
          version: 1,
          status: 'published',
          author_principal_id: '15e4255b-1111-4111-8111-111111111111',
          document: SAMPLE_DOC,
          instantiation_count: 2,
        },
      ],
      draftListRows: [
        {
          id: 'bp-2',
          key: 'beta',
          owner_principal_id: '22222222-2222-4222-8222-222222222222',
          owner_kind: 'group',
          owner_display_name: 'Platform Crew',
          version: 1,
          status: 'draft',
          author_principal_id: '15e4255b-1111-4111-8111-111111111111',
          document: SAMPLE_DOC,
          instantiation_count: 0,
          has_published: false,
        },
      ],
    });

    const rows = await registry.list(readWriteCaller);
    expect(rows.map((r) => ({ key: r.key, ownerKind: r.ownerKind, ownerDisplayName: r.ownerDisplayName }))).toEqual([
      { key: 'alpha', ownerKind: 'human', ownerDisplayName: 'alice_handle' },
      { key: 'beta', ownerKind: 'group', ownerDisplayName: 'Platform Crew' },
    ]);
    const listQueries = mockPoolQuery.mock.calls.filter((c) => typeof c[0] === 'string' && c[0].includes('LEFT JOIN principals bp_owner ON bp_owner.id = b.owner_principal_id'));
    expect(listQueries).toHaveLength(2);
  });
});
