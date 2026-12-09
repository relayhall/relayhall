// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AdminOverview, AdminShell } from './AdminPage';

const useMyPrincipal = vi.fn();
vi.mock('../hooks/usePrincipals', () => ({ useMyPrincipal: () => useMyPrincipal() }));

vi.mock('../contexts/PluginContext', () => ({
  usePlugins: () => ({ loading: false, pluginRoutes: [], plugins: [], pluginSidebarItems: [] }),
}));

vi.mock('../contexts/RelayHallConfigContext', () => ({
  useRelayHallConfig: () => ({ config: { features: { auditLog: true } } }),
}));

vi.mock('../utils/pluginSettingsApi', () => ({
  fetchAdministeredPlugins: () => Promise.reject(Object.assign(new Error('refused'), { status: 403 })),
}));

const origFetch = globalThis.fetch;

beforeEach(() => {
  useMyPrincipal.mockReturnValue({
    me: { id: 'p-root', role: 'admin' },
    scopes: ['root'],
    settingsSurfaces: null,
    loading: false,
    failed: false,
    reload: () => {},
  });
});

afterEach(() => {
  cleanup();
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

function renderAdmin() {
  return render(
    <MemoryRouter initialEntries={['/admin']}>
      <Routes>
        <Route path="/admin" element={<AdminShell />}>
          <Route index element={<AdminOverview />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('AdminOverview Connector clients status card (LC-L2a §6.1)', () => {
  test('shows no signing key is set when distribution key is unconfigured', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        configured: false,
        reason: 'no signing key is set',
        message: 'No signing key is set (RELAYHALL_CONNECTOR_SIGNING_KEY). The board serves no client until configured.',
        trustMode: 'publisher',
        instanceKeyFingerprint: null,
        platforms: [],
      }),
    }) as unknown as typeof fetch;

    renderAdmin();
    expect(await screen.findByRole('heading', { name: 'Connector clients' })).toBeInTheDocument();
    expect(screen.getByText('No signing key is set')).toBeInTheDocument();
  });

  test('shows fingerprint and served platform digests when signing key is set', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        configured: true,
        reason: 'signing key configured',
        message: 'Instance distribution signing key is loaded from environment memory.',
        trustMode: 'publisher',
        instanceKeyFingerprint: 'abcd1234'.repeat(8),
        platforms: [
          {
            platform: 'windows-x64',
            version: '1.9.0',
            sourceDigest: 'fedcba987654' + '0'.repeat(52),
            servable: true,
            verificationNote: 'publisher signature verified',
          },
        ],
      }),
    }) as unknown as typeof fetch;

    renderAdmin();
    expect(await screen.findByText(/Signing key configured \(abcd1234abcd1234\)/)).toBeInTheDocument();
    expect(screen.getByText('windows-x64 · 1.9.0')).toBeInTheDocument();
    expect(screen.getByText(/fedcba987654 · served/)).toBeInTheDocument();
  });
});
