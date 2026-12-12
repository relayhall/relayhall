// @vitest-environment jsdom
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ authenticated: false }));
const runtime = vi.hoisted(() => ({ themeTokens: {}, customCssUrl: '/api/appearance/assets/custom-css/abc' }));
const loadAppearanceRuntime = vi.hoisted(() => vi.fn(async () => runtime));
const applyAppearanceRuntime = vi.hoisted(() => vi.fn());

vi.mock('../config/relayhall', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/relayhall')>();
  return { ...actual, fetchConfig: vi.fn(async () => actual.DEFAULT_CONFIG) };
});
vi.mock('../utils/auth', () => ({ auth: { isAuthenticated: () => state.authenticated } }));
vi.mock('../services/appearance', () => ({ loadAppearanceRuntime }));
vi.mock('../utils/appearanceRuntime', () => ({
  applyAppearanceRuntime,
  canBypassCustomAssets: () => ({ skipCustom: false, safeModeParam: false, excludedRoute: false }),
}));

import { RelayHallConfigProvider } from './RelayHallConfigContext';

describe('RelayHallConfigProvider', () => {
  beforeEach(() => {
    state.authenticated = false;
    loadAppearanceRuntime.mockClear();
    applyAppearanceRuntime.mockClear();
  });

  it('loads the Appearance runtime when a session starts after the first render', async () => {
    const { rerender } = render(<RelayHallConfigProvider authenticated={false}><div /></RelayHallConfigProvider>);
    await waitFor(() => expect(applyAppearanceRuntime).toHaveBeenCalledWith(null, expect.objectContaining({ authenticated: false })));
    expect(loadAppearanceRuntime).not.toHaveBeenCalled();

    state.authenticated = true;
    rerender(<RelayHallConfigProvider authenticated><div /></RelayHallConfigProvider>);

    await waitFor(() => expect(applyAppearanceRuntime).toHaveBeenCalledWith(runtime, expect.objectContaining({ authenticated: true })));
    expect(loadAppearanceRuntime).toHaveBeenCalledTimes(1);
  });
  it('discards a runtime that resolves after the session has ended', async () => {
    let finish!: (value: typeof runtime) => void;
    loadAppearanceRuntime.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    state.authenticated = true;
    const { rerender } = render(<RelayHallConfigProvider authenticated><div /></RelayHallConfigProvider>);
    await waitFor(() => expect(loadAppearanceRuntime).toHaveBeenCalled());
    state.authenticated = false;
    rerender(<RelayHallConfigProvider authenticated={false}><div /></RelayHallConfigProvider>);
    await act(async () => finish(runtime));
    expect(applyAppearanceRuntime).not.toHaveBeenCalledWith(runtime, expect.anything());
    expect(applyAppearanceRuntime).toHaveBeenLastCalledWith(null, expect.objectContaining({ authenticated: false }));
  });

});
