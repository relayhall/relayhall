import {
  defaultUsagePreferences,
  normalizeStoredUsagePreferences,
  validateUsagePreferences,
} from '../services/PluginUsagePreferences';
import { UsageQuotaService } from '../services/UsageQuotaService';
import { PluginSettingsError } from '../services/PluginSettingsSchema';

describe('PluginUsagePreferences validation', () => {
  it('accepts valid all / selected / none sidebar modes and reversible dedup rules', () => {
    const valid = validateUsagePreferences({
      sidebarSelection: {
        mode: 'selected',
        selectedKeys: ['source:c1:openai:acct-1', 'connector:c2', 'source:c1:openai:acct-1'],
      },
      dedup: {
        mergedPools: [
          {
            id: 'codex-hermes-1',
            label: 'Work OpenAI',
            primaryKey: 'source:c1:openai:acct-1',
            memberKeys: ['source:c1:openai:acct-1', 'source:c2:hermes:local'],
            confirmed: true,
          },
        ],
        separateKeys: ['source:c3:claude-code:acct-3'],
        dismissedMatchKeys: ['match:a|b'],
      },
    });
    expect(valid.sidebarSelection.mode).toBe('selected');
    expect(valid.sidebarSelection.selectedKeys).toEqual(['source:c1:openai:acct-1', 'connector:c2']);
    expect(valid.dedup.mergedPools).toHaveLength(1);
    expect(valid.dedup.separateKeys).toEqual(['source:c3:claude-code:acct-3']);

    const noneMode = validateUsagePreferences({
      sidebarSelection: { mode: 'none', selectedKeys: ['source:c1:openai:acct-1'] },
    });
    expect(noneMode.sidebarSelection).toEqual({ mode: 'none', selectedKeys: [] });
  });

  it.each([
    ['non-object', 'bad'],
    ['unknown top-level key', { extra: true }],
    ['invalid sidebar mode', { sidebarSelection: { mode: 'custom' } }],
    ['control characters in key', { sidebarSelection: { mode: 'selected', selectedKeys: ['bad\nkey'] } }],
    ['single-member merged pool', { dedup: { mergedPools: [{ id: 'p1', primaryKey: 'a', memberKeys: ['a'] }] } }],
    ['primaryKey outside memberKeys', { dedup: { mergedPools: [{ id: 'p1', primaryKey: 'c', memberKeys: ['a', 'b'] }] } }],
    ['invalid pool id', { dedup: { mergedPools: [{ id: 'Bad Id!', primaryKey: 'a', memberKeys: ['a', 'b'] }] } }],
  ])('refuses %s with PLUGIN_SETTINGS_INVALID', (_label, payload) => {
    expect(() => validateUsagePreferences(payload)).toThrow(PluginSettingsError);
  });

  it('falls back safely to defaultUsagePreferences when stored row is malformed', () => {
    expect(normalizeStoredUsagePreferences({ sidebarSelection: { mode: 'bogus' } })).toEqual(defaultUsagePreferences());
  });
});

describe('UsageQuotaService.readAuthorizedConnectors cross-user & revocation scoping', () => {
  it('queries strictly active non-hold connectors owned by caller accountId', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const mockDb = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        return {
          rows: [
            {
              connector_id: '11111111-1111-4111-8111-111111111111',
              handle: 'work-codex',
              display_name: 'Work Codex',
              service_slug: 'work-codex',
              service_name: 'Work Codex Connector',
              last_observed_at: new Date('2026-12-16T10:00:00Z'),
              quota_account_count: 1,
              source_products: ['codex'],
            },
          ],
        };
      }),
    };

    const svc = new UsageQuotaService(mockDb as any);
    const aliceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const result = await svc.readAuthorizedConnectors(aliceId);

    expect(queries).toHaveLength(1);
    expect(queries[0].params).toEqual([aliceId]);
    expect(queries[0].sql).toContain("c.parent_principal_id = $1::uuid");
    expect(queries[0].sql).toContain("c.status = 'active'");
    expect(queries[0].sql).toContain('connector_hold_enrolments');
    expect(result).toEqual([
      {
        connectorId: '11111111-1111-4111-8111-111111111111',
        handle: 'work-codex',
        displayName: 'Work Codex',
        serviceSlug: 'work-codex',
        serviceName: 'Work Codex Connector',
        sourceProducts: ['codex'],
        quotaAccountCount: 1,
        lastObservedAt: '2026-12-16T10:00:00.000Z',
      },
    ]);
  });
});
