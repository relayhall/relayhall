// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MyPluginsPanel } from './MyPluginsPanel';
import { UsageLimitsSettingsSection } from './UsageLimitsSettingsSection';
import type {
  AuthorizedConnectorSummary,
  QuotaAccountSnapshotSummary,
  UsagePreferences,
} from '../../utils/pluginSettingsApi';

const calls = vi.hoisted(() => ({
  list: [] as Array<{ url: string; init?: RequestInit }>,
  routes: {} as Record<string, () => Response>,
}));

vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (url: string, init?: RequestInit) => {
    calls.list.push({ url, init });
    const method = init?.method ?? 'GET';
    const handler = calls.routes[`${method} ${url}`];
    return handler ? handler() : new Response(JSON.stringify({ code: 'NOT_STUBBED' }), { status: 500 });
  }),
}));

vi.mock('../access/StepUpDialog', () => ({
  StepUpDialog: () => null,
}));

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  calls.list = [];
  calls.routes = {};
});
afterEach(cleanup);

const baseConnectors: AuthorizedConnectorSummary[] = [
  {
    connectorId: 'conn-codex',
    handle: 'mac-codex',
    displayName: 'Mac Codex',
    serviceSlug: 'mac-codex',
    serviceName: 'Mac Codex',
    sourceProducts: ['codex'],
    quotaAccountCount: 1,
    lastObservedAt: new Date(Date.now() - 120_000).toISOString(),
  },
  {
    connectorId: 'conn-hermes',
    handle: 'mac-hermes',
    displayName: 'Mac Hermes',
    serviceSlug: 'mac-hermes',
    serviceName: 'Mac Hermes',
    sourceProducts: ['hermes'],
    quotaAccountCount: 1,
    lastObservedAt: new Date(Date.now() - 60_000).toISOString(),
  },
];

const baseAccounts: QuotaAccountSnapshotSummary[] = [
  {
    connectorId: 'conn-codex',
    sourceProduct: 'codex',
    provider: 'openai',
    providerAccountId: 'pool-work',
    label: 'Personal',
    observedAt: new Date(Date.now() - 120_000).toISOString(),
    status: 'reported',
    windows: [{ used: 40, limit: 100, unit: 'percent' }],
  },
  {
    connectorId: 'conn-hermes',
    sourceProduct: 'hermes',
    provider: 'hermes',
    providerAccountId: 'local',
    label: 'Personal',
    observedAt: new Date(Date.now() - 60_000).toISOString(),
    status: 'unsupported',
    windows: [],
  },
];

const emptyPrefs: UsagePreferences = {
  sidebarSelection: { mode: 'all', selectedKeys: [] },
  dedup: { mergedPools: [], separateKeys: [], dismissedMatchKeys: [] },
};

test('UsageLimitsSettingsSection shows honest single empty state when user has no authorized connectors', () => {
  render(
    <UsageLimitsSettingsSection
      authorizedConnectors={[]}
      availableAccounts={[]}
      value={emptyPrefs}
      onChange={vi.fn()}
    />,
  );
  expect(screen.getByText(/No authorized connectors or quota accounts are connected/i)).toBeInTheDocument();
  expect(screen.queryByText(/Shared-account deduplication/i)).not.toBeInTheDocument();
});

test('supports selecting none or specific accounts and reversible Codex + Hermes deduplication', () => {
  const changes: UsagePreferences[] = [];
  const Harness = () => {
    const [prefs, setPrefs] = React.useState(emptyPrefs);
    return (
      <UsageLimitsSettingsSection
        authorizedConnectors={baseConnectors}
        availableAccounts={baseAccounts}
        value={prefs}
        onChange={(next) => {
          changes.push(next);
          setPrefs(next);
        }}
      />
    );
  };
  const React = require('react');
  render(<Harness />);

  // Ambiguous Codex + Hermes match (same label 'Personal' across different providers) surfaces for confirmation
  expect(screen.getByText(/Possible shared accounts \(needs confirmation\)/i)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm shared account' }));
  expect(screen.getByText(/Linked shared accounts/i)).toBeInTheDocument();
  expect(changes.at(-1)?.dedup.mergedPools).toHaveLength(1);

  // Reversible: Separate unlinks back
  fireEvent.click(screen.getByRole('button', { name: 'Separate' }));
  expect(changes.at(-1)?.dedup.mergedPools).toHaveLength(0);

  // Select none hides sidebar cleanly with non-contradictory message
  fireEvent.click(screen.getByLabelText(/None \(hide sidebar rows\)/i));
  expect(screen.getByText(/Sidebar rows are hidden by your preference/i)).toBeInTheDocument();
  expect(changes.at(-1)?.sidebarSelection.mode).toBe('none');
});

test('MyPluginsPanel saves usagePreferences alongside schema values and shows clear feedback', async () => {
  calls.routes['GET /api/plugin-host/choices'] = json({
    plugins: [
      { name: 'usage-limits', label: 'Usage Limits', state: 'required', enabled: true, userControlled: false, revision: 0 },
    ],
  });
  calls.routes['GET /api/plugin-host/usage-limits/settings'] = json({
    name: 'usage-limits',
    label: 'Usage Limits',
    revision: 2,
    schema: [
      { key: 'sidebar-accounts', label: 'Accounts in the sidebar', type: 'integer', min: 1, max: 3, default: 3, scope: 'account_overridable' },
      { key: 'sidebar-grouping', label: 'Group the sidebar by provider', type: 'boolean', default: false, scope: 'account_overridable' },
    ],
    values: { 'sidebar-accounts': 3, 'sidebar-grouping': false },
    sources: {
      'sidebar-accounts': { source: 'default', locked: false },
      'sidebar-grouping': { source: 'default', locked: false },
    },
    stale: [],
    authorizedConnectors: baseConnectors,
    availableAccounts: baseAccounts,
    usagePreferences: emptyPrefs,
  });
  calls.routes['PUT /api/plugin-host/usage-limits/settings/account'] = json({
    success: true,
    revision: 3,
    changedKeys: [],
    usagePreferences: { ...emptyPrefs, sidebarSelection: { mode: 'none', selectedKeys: [] } },
  });

  render(<MyPluginsPanel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
  await screen.findByText(/Sidebar accounts & connectors/i);
  fireEvent.click(screen.getByLabelText(/None \(hide sidebar rows\)/i));
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

  await screen.findByText('Your settings are saved.');
  const putCall = calls.list.find((c) => c.init?.method === 'PUT' && c.url.endsWith('/settings/account'))!;
  const body = JSON.parse(String(putCall.init!.body));
  expect(body.usagePreferences.sidebarSelection.mode).toBe('none');
});
