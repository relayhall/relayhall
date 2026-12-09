// @vitest-environment jsdom
/*
 * E1191 (R-10): the shell no longer asks `GET /plugin-admin` on every load
 * when `GET /principals/me` already answered `pluginAdministrator` (the same
 * predicate, server side: backend principalsMePluginAdministrator.test.ts).
 * A board without the field keeps the old probe, after the identity read.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

const principal = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const fetchAdministeredPlugins = vi.hoisted(() => vi.fn());

vi.mock('./usePrincipals', () => ({ useMyPrincipal: () => principal.value }));
vi.mock('../contexts/PluginContext', () => ({ usePlugins: () => ({ plugins: [], loading: false }) }));
vi.mock('../utils/pluginSettingsApi', () => ({ fetchAdministeredPlugins }));

import { useAdminAudience } from './useAdminAudience';

const me = { id: 'p1', role: 'user', handle: 'x' };
afterEach(() => { fetchAdministeredPlugins.mockReset(); });

describe('useAdminAudience and the plugin-admin answer (E1191)', () => {
  test.each([true, false])('pluginAdministrator=%s on /principals/me: no probe, the answer is used', async (flag) => {
    principal.value = { me, scopes: ['tasks:read'], settingsSurfaces: null, pluginAdministrator: flag, loading: false, failed: false };
    const { result } = renderHook(() => useAdminAudience());
    expect(result.current.loading).toBe(false);
    expect(result.current.audience.pluginAdmin).toBe(flag);
    await new Promise((done) => setTimeout(done, 0));
    expect(fetchAdministeredPlugins).not.toHaveBeenCalled();
  });

  test('an older board (no field) is probed once, after the identity read', async () => {
    fetchAdministeredPlugins.mockResolvedValue([]);
    principal.value = { me, scopes: ['tasks:read'], settingsSurfaces: null, pluginAdministrator: null, loading: false, failed: false };
    const { result } = renderHook(() => useAdminAudience());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchAdministeredPlugins).toHaveBeenCalledTimes(1);
    expect(result.current.audience.pluginAdmin).toBe(true);
  });

  test('no probe while the identity read is pending', async () => {
    principal.value = { me: null, scopes: undefined, settingsSurfaces: undefined, pluginAdministrator: undefined, loading: true, failed: false };
    const { result } = renderHook(() => useAdminAudience());
    await new Promise((done) => setTimeout(done, 0));
    expect(fetchAdministeredPlugins).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(true);
  });
});
