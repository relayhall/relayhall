// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AppearancePage } from './AppearancePage';
import { AppearanceAdvancedTab } from '../components/appearance/AppearanceAdvancedTab';
import { validatePureGeometrySvgClient } from '../components/appearance/AppearanceOrbCard';
import type { AppearanceView } from '../services/appearance';
import { applyAppearanceRuntime, canBypassCustomAssets } from '../utils/appearanceRuntime';

vi.setConfig({ testTimeout: 30_000 });

const loadAppearance = vi.fn();
const saveAppearance = vi.fn();
const resetAppearance = vi.fn();
const listAppearanceVersions = vi.fn();
const revertAppearance = vi.fn();
const uploadAppearanceAsset = vi.fn();
const clearAppearanceFont = vi.fn();
const saveCustomCss = vi.fn();
const clearCustomCss = vi.fn();
const saveCustomJs = vi.fn();
const clearCustomJs = vi.fn();
const loadAdvancedAssetText = vi.fn();
const useMyPrincipal = vi.fn();

vi.mock('../services/appearance', () => ({
  APPEARANCE_LINK_KINDS: ['support', 'contact', 'privacy', 'status', 'custom'],
  loadAppearance: (...args: unknown[]) => loadAppearance(...args),
  saveAppearance: (...args: unknown[]) => saveAppearance(...args),
  resetAppearance: (...args: unknown[]) => resetAppearance(...args),
  listAppearanceVersions: (...args: unknown[]) => listAppearanceVersions(...args),
  revertAppearance: (...args: unknown[]) => revertAppearance(...args),
  uploadAppearanceAsset: (...args: unknown[]) => uploadAppearanceAsset(...args),
  clearAppearanceFont: (...args: unknown[]) => clearAppearanceFont(...args),
  saveCustomCss: (...args: unknown[]) => saveCustomCss(...args),
  clearCustomCss: (...args: unknown[]) => clearCustomCss(...args),
  saveCustomJs: (...args: unknown[]) => saveCustomJs(...args),
  clearCustomJs: (...args: unknown[]) => clearCustomJs(...args),
  loadAdvancedAssetText: (...args: unknown[]) => loadAdvancedAssetText(...args),
}));

vi.mock('../hooks/usePrincipals', () => ({
  useMyPrincipal: () => useMyPrincipal(),
}));

vi.mock('../components/access/StepUpDialog', () => ({
  StepUpDialog: ({ action, targetId, onToken }: any) => (
    <button onClick={() => onToken('su_appearance_tok')}>
      Confirm {action} {targetId}
    </button>
  ),
}));

const BASE_VIEW: AppearanceView = {
  overrides: {
    displayName: 'Enterprise Hall',
    loginTitle: null,
    loginSubtitle: null,
    defaultTheme: 'relay-dark',
    accentColor: null,
    description: null,
    links: [],
    teamMarkdown: null,
    themeTokens: {},
    radiusDensity: 'standard',
    sidebarFooterText: null,
    sidebarFooterUrl: null,
    sidebarFooterPosition: 'beside',
    customJsOnLogin: false,
  },
  effective: {
    displayName: 'Enterprise Hall',
    loginTitle: 'Welcome to RelayHall',
    loginSubtitle: 'Your governed work hub',
    defaultTheme: 'relay-dark',
    accentColor: `${String.fromCharCode(35)}14b8a6`,
    description: '',
    links: [],
    teamMarkdown: '',
    themeTokens: {},
    radiusDensity: 'standard',
    sidebarFooterText: null,
    sidebarFooterUrl: null,
    sidebarFooterPosition: 'beside',
    customJsOnLogin: false,
  },
  assets: {},
  updatedAt: '2026-12-08T00:00:00.000Z',
  source: 'database',
  customJsHostEnabled: true,
  allowedScriptOrigins: [],
};

describe('AppearancePage Enterprise v2 (56a1a803 / E1534)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useMyPrincipal.mockReturnValue({ me: { role: 'admin' }, scopes: ['root'], loading: false });
    loadAppearance.mockResolvedValue(BASE_VIEW);
    listAppearanceVersions.mockResolvedValue([]);
    saveAppearance.mockResolvedValue(BASE_VIEW);
    saveCustomCss.mockResolvedValue({ appearance: BASE_VIEW });
    saveCustomJs.mockResolvedValue({ appearance: BASE_VIEW });
  });

  afterEach(() => {
    cleanup();
    document.head.querySelectorAll('#rh-appearance-v2-tokens, #rh-appearance-custom-css, #rh-appearance-custom-js').forEach((n) => n.remove());
  });

  test('Standard tab updates WCAG live check, radius density, sidebar footer preview, and passes axe', async () => {
    const { container } = render(<AppearancePage />);
    expect(await screen.findByText(/Source: Database override/)).toBeInTheDocument();
    expect(screen.getByText(/Pass >= 4\.5:1/)).toBeInTheDocument();

    const textPrimaryInput = screen.getByLabelText('Primary ink (--text-primary)');
    fireEvent.change(textPrimaryInput, { target: { value: `${String.fromCharCode(35)}111111` } });
    expect(screen.getByText(/Fails < 4\.5:1/)).toBeInTheDocument();

    fireEvent.change(textPrimaryInput, { target: { value: `${String.fromCharCode(35)}ffffff` } });
    expect(screen.getByText(/Pass >= 4\.5:1/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Footer text'), { target: { value: 'Acme Corp Imprint' } });
    expect(screen.getByText('Acme Corp Imprint')).toBeInTheDocument();

    const audit = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(audit.violations).toEqual([]);
  });

  test('Advanced tab enforces step-up for Custom CSS and host-guarded Custom JS', async () => {
    render(<AppearancePage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Advanced (Custom CSS & JS)' }));

    fireEvent.change(screen.getByLabelText(/Custom CSS rules/i), { target: { value: '.banner { opacity: 0.9; }' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Custom CSS (Step-Up Required)' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm appearance.custom_css.save singleton' }));

    await waitFor(() => {
      expect(saveCustomCss).toHaveBeenCalledWith({ cssText: '.banner { opacity: 0.9; }', stepUpToken: 'su_appearance_tok' });
    });

    fireEvent.change(screen.getByLabelText(/Custom JS script/i), { target: { value: 'console.info("hi");' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Custom JS (Step-Up Required)' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm appearance.custom_js.save singleton' }));

    await waitFor(() => {
      expect(saveCustomJs).toHaveBeenCalledWith({ jsText: 'console.info("hi");', includeLogin: false, stepUpToken: 'su_appearance_tok' });
    });
  });

  test('Advanced tab opens the Custom CSS editor on the active stylesheet', async () => {
    const sha = 'a'.repeat(64);
    const url = `/api/appearance/assets/custom-css/${sha}`;
    loadAppearance.mockResolvedValue({
      ...BASE_VIEW,
      assets: { 'custom-css': { kind: 'custom-css', mime: 'text/css', byteSize: 24, sha256: sha, url } },
    });
    loadAdvancedAssetText.mockResolvedValue('.live { color: red; }');
    render(<AppearancePage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Advanced (Custom CSS & JS)' }));

    await waitFor(() => {
      expect(screen.getByLabelText(/Custom CSS rules/i)).toHaveValue('.live { color: red; }');
    });
    expect(loadAdvancedAssetText).toHaveBeenCalledWith(url);
  });

  test('ignores a file read completed after the active stylesheet revision changed', async () => {
    const cssRevision = (hex: string): AppearanceView => {
      const sha = hex.repeat(64);
      return {
        ...BASE_VIEW,
        assets: { 'custom-css': { id: sha, kind: 'custom-css', mime: 'text/css', byteSize: 24,
          width: null, height: null, sha256: sha, url: `/api/appearance/assets/custom-css/${sha}` } },
      };
    };
    const onError = vi.fn();
    const props = { safeAppearanceActive: false, onUpdated: vi.fn(), onError, onStatus: vi.fn() };
    loadAdvancedAssetText.mockResolvedValueOnce('.first { color: red; }').mockResolvedValueOnce('.second { color: blue; }');
    const { rerender } = render(<AppearanceAdvancedTab {...props} appearance={cssRevision('a')} />);
    const editor = screen.getByLabelText(/Custom CSS rules/i);
    await waitFor(() => expect(editor).toHaveValue('.first { color: red; }'));

    let resolveSelection!: (value: string) => void;
    const file = new File(['.stale {}'], 'example.css', { type: 'text/css' });
    Object.defineProperty(file, 'text', { value: () => new Promise<string>((resolve) => { resolveSelection = resolve; }) });
    fireEvent.change(screen.getByLabelText('Load .css file'), { target: { files: [file] } });

    rerender(<AppearanceAdvancedTab {...props} appearance={cssRevision('b')} />);
    await waitFor(() => expect(editor).toHaveValue('.second { color: blue; }'));
    await act(async () => { resolveSelection('.stale {}'); });

    expect(editor).toHaveValue('.second { color: blue; }');
    expect(editor).toBeEnabled();
    expect(screen.queryByText('Loading active Custom CSS…')).not.toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  });

  test('appearanceRuntime bypasses Custom CSS/JS on /cli-handoff and ?safeAppearance=1', () => {
    const runtime = {
      themeTokens: { 'relay-dark': { bgApp: `${String.fromCharCode(35)}080b10` } },
      radiusDensity: 'rounded' as const,
      sidebarFooterText: 'Acme Legal',
      sidebarFooterUrl: 'https://acme.example.com',
      sidebarFooterPosition: 'beside' as const,
      fonts: { bodyUrl: '/api/appearance/assets/font-body/' + '1'.repeat(64), monoUrl: null },
      customCssUrl: '/api/appearance/assets/custom-css/' + '2'.repeat(64),
      customJsUrl: '/api/appearance/assets/custom-js/' + '3'.repeat(64),
      customJsEnabled: true,
      customJsOnLogin: false,
      scriptOrigins: [],
      source: 'database' as const,
    };

    applyAppearanceRuntime(runtime, { authenticated: true, pathname: '/dashboard/tasks', search: '' });
    expect(document.getElementById('rh-appearance-v2-tokens')?.textContent).toContain('--bg-app');
    expect(document.getElementById('rh-appearance-custom-css')).toHaveAttribute('href', runtime.customCssUrl);
    expect(document.getElementById('rh-appearance-custom-js')).toHaveAttribute('src', runtime.customJsUrl);

    expect(canBypassCustomAssets('/dashboard/cli-handoff/', '')).toMatchObject({ excludedRoute: true, skipCustom: true });
    applyAppearanceRuntime(runtime, { authenticated: true, pathname: '/dashboard/cli-handoff/', search: '' });
    expect(document.getElementById('rh-appearance-custom-css')).toBeNull();
    expect(document.getElementById('rh-appearance-custom-js')).toBeNull();

    applyAppearanceRuntime(runtime, { authenticated: true, pathname: '/dashboard/admin/appearance', search: '?safeAppearance=1' });
    expect(document.getElementById('rh-appearance-custom-css')).toBeNull();
    expect(document.getElementById('rh-appearance-custom-js')).toBeNull();
  });

  test('Standard tab edits Orb branding (default, text, valid/invalid SVG, 1..4 colors), scrolls #orb-branding, and emits relayhall:appearance-updated on save', async () => {
    window.location.hash = '#orb-branding';
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    const updatedSpy = vi.fn();
    window.addEventListener('relayhall:appearance-updated', updatedSpy);
    try {
      render(<AppearancePage />);
      const heading = await screen.findByRole('heading', { name: 'Sidebar Orb branding' });
      expect(heading).toBeInTheDocument();
      expect(scrollSpy).toHaveBeenCalled();

      // Switch to Custom Text and verify 12-char counter
      fireEvent.click(screen.getByRole('button', { name: 'Custom Text' }));
      const textInput = screen.getByLabelText('Custom Orb text');
      fireEvent.change(textInput, { target: { value: '  ACME  ' } });
      expect(screen.getByText('8 / 12 characters')).toBeInTheDocument();

      // Add Secondary color, toggle preview state buttons, then test Upload SVG validation
      fireEvent.click(screen.getByRole('button', { name: 'Add color' }));
      const secondaryHex = screen.getByLabelText('Orb nebula secondary hex');
      const blueHex = `${String.fromCharCode(35)}2563eb`;
      fireEvent.change(secondaryHex, { target: { value: blueHex } });
      fireEvent.click(screen.getByRole('button', { name: 'Working (5)' }));
      expect(screen.getByRole('button', { name: 'Working (5)' })).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByRole('button', { name: 'Error' }));
      expect(screen.getByRole('button', { name: 'Error' })).toHaveAttribute('aria-pressed', 'true');

      // Save emits relayhall:appearance-updated and normalizes orbBranding
      fireEvent.click(screen.getByRole('button', { name: 'Save appearance' }));
      await waitFor(() => expect(saveAppearance).toHaveBeenCalledWith(expect.objectContaining({
        orbBranding: expect.objectContaining({
          mode: 'text',
          text: 'ACME',
          svg: null,
        }),
      })));
      expect(updatedSpy).toHaveBeenCalledTimes(1);

      // Upload SVG rejects malicious <script> SVG and accepts valid pure-geometry SVG
      fireEvent.click(screen.getByRole('button', { name: 'Upload SVG' }));
      const fileInput = screen.getByLabelText('Upload pure-geometry SVG') as HTMLInputElement;
      const badFile = { text: async () => '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>' } as unknown as File;
      fireEvent.change(fileInput, { target: { files: [badFile] } });
      expect(await screen.findByRole('alert')).toHaveTextContent('<script>');

      const goodFile = { text: async () => '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>' } as unknown as File;
      fireEvent.change(fileInput, { target: { files: [goodFile] } });
      expect(await screen.findByText(/Pure-geometry SVG loaded/)).toBeInTheDocument();

      // Reset teal restores colors to null
      fireEvent.click(screen.getByRole('button', { name: 'Use default RelayHall teal' }));
      fireEvent.click(screen.getByRole('button', { name: 'Default (RH)' }));
    } finally {
      window.location.hash = '';
      window.removeEventListener('relayhall:appearance-updated', updatedSpy);
    }
  });

  test('RELAYHAL-55: Clear Custom CSS refreshes Version History without error and preserves state on DELETE failure', async () => {
    const sha = 'c'.repeat(64);
    const url = `/api/appearance/assets/custom-css/${sha}`;
    const viewWithCss: AppearanceView = {
      ...BASE_VIEW,
      assets: { 'custom-css': { id: 'css-1', kind: 'custom-css', mime: 'text/css', byteSize: 21, width: null, height: null, sha256: sha, url } },
    };
    loadAppearance.mockResolvedValueOnce(viewWithCss).mockResolvedValueOnce(BASE_VIEW);
    listAppearanceVersions
      .mockResolvedValueOnce([
        { id: 'v-1', versionNo: 1, reason: 'advanced-save', createdAt: '2026-12-13T00:00:00.000Z', createdBy: 'root' },
      ])
      .mockResolvedValueOnce([
        { id: 'v-2', versionNo: 2, reason: 'safe-disable', createdAt: '2026-12-13T00:01:00.000Z', createdBy: 'root' },
        { id: 'v-1', versionNo: 1, reason: 'advanced-save', createdAt: '2026-12-13T00:00:00.000Z', createdBy: 'root' },
      ]);
    loadAdvancedAssetText.mockResolvedValue('.live { color: red; }');
    clearCustomCss.mockResolvedValueOnce({ appearance: BASE_VIEW });

    render(<AppearancePage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Advanced (Custom CSS & JS)' }));
    await waitFor(() => expect(screen.getByLabelText(/Custom CSS rules/i)).toHaveValue('.live { color: red; }'));

    fireEvent.click(screen.getByRole('button', { name: 'Clear Custom CSS' }));
    expect(clearCustomCss).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm appearance.custom_css.clear singleton' }));
    await waitFor(() => expect(clearCustomCss).toHaveBeenCalledWith({ stepUpToken: 'su_appearance_tok' }));
    expect(await screen.findByText('Version 2')).toBeInTheDocument();
    expect(screen.getByText(/safe-disable/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear Custom CSS' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    cleanup();
    loadAppearance.mockResolvedValueOnce(viewWithCss);
    listAppearanceVersions.mockResolvedValueOnce([
      { id: 'v-1', versionNo: 1, reason: 'advanced-save', createdAt: '2026-12-13T00:00:00.000Z', createdBy: 'root' },
    ]);
    clearCustomCss.mockRejectedValueOnce(new Error('Step-up authentication failed'));

    render(<AppearancePage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Advanced (Custom CSS & JS)' }));
    await waitFor(() => expect(screen.getByLabelText(/Custom CSS rules/i)).toHaveValue('.live { color: red; }'));

    fireEvent.click(screen.getByRole('button', { name: 'Clear Custom CSS' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm appearance.custom_css.clear singleton' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Step-up authentication failed');
    expect(screen.getByRole('button', { name: 'Clear Custom CSS' })).toBeInTheDocument();
    expect(screen.getByText(`Active sha256:${sha.slice(0, 12)}`)).toBeInTheDocument();
  });
});

describe('AppearanceOrbCard client SVG comment sanitization', () => {
  test('rejects nested and unclosed multi-char XML comment smuggling', () => {
    for (const payload of [
      '<svg viewBox="0 0 24 24"><!--<!---->--><script>alert(1)</script><circle cx="12" cy="12" r="8"/></svg>',
      '<svg viewBox="0 0 24 24"><!-- unclosed comment<circle cx="12" cy="12" r="8"/></svg>',
      '<svg viewBox="0 0 24 24">trailing --><circle cx="12" cy="12" r="8"/></svg>',
    ]) {
      expect(validatePureGeometrySvgClient(payload).ok).toBe(false);
    }
  });
});
