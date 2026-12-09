import React, { useState } from 'react';
import { Upload, XCircle } from 'lucide-react';
import {
  type AppearanceOverrides,
  type AppearanceView,
  type RadiusDensity,
  type SidebarFooterPosition,
  type ThemeTokenKey,
} from '../../services/appearance';
import { BUILT_IN_THEMES, THEME_LABELS, type BuiltInTheme } from '../../utils/theme';
import { canonicalHexColour, wcagContrastRatio } from '../../utils/appearanceRuntime';

interface AppearanceTokensCardProps {
  draft: AppearanceOverrides;
  appearance: AppearanceView;
  uploading: string | null;
  onChangeDraft: (updater: (prev: AppearanceOverrides) => AppearanceOverrides) => void;
  onUploadFont: (kind: 'font-body' | 'font-mono', file?: File) => void;
  onClearFont: (kind: 'font-body' | 'font-mono') => void;
}

const TOKEN_FIELDS: Array<{ key: ThemeTokenKey; label: string; group: 'ground' | 'border' | 'ink' }> = [
  { key: 'bgApp', label: 'App background (--bg-app)', group: 'ground' },
  { key: 'bgSurface', label: 'Surface (--bg-surface)', group: 'ground' },
  { key: 'bgElevated', label: 'Elevated (--bg-elevated)', group: 'ground' },
  { key: 'borderSubtle', label: 'Subtle border (--border-subtle)', group: 'border' },
  { key: 'borderDefault', label: 'Default border (--border-default)', group: 'border' },
  { key: 'borderStrong', label: 'Strong border (--border-strong)', group: 'border' },
  { key: 'textPrimary', label: 'Primary ink (--text-primary)', group: 'ink' },
  { key: 'textSecondary', label: 'Secondary ink (--text-secondary)', group: 'ink' },
  { key: 'accentColor', label: 'Theme accent (--accent-color)', group: 'ink' },
];

const HASH = String.fromCharCode(35);
const THEME_BASELINE_HEX: Record<BuiltInTheme, Record<ThemeTokenKey, string>> = {
  'relay-dark': {
    bgApp: `${HASH}0a0d11`, bgSurface: `${HASH}0f1216`, bgElevated: `${HASH}161a20`,
    borderSubtle: `${HASH}222831`, borderDefault: `${HASH}303844`, borderStrong: `${HASH}465161`,
    textPrimary: `${HASH}f2f4f7`, textSecondary: `${HASH}b6bec9`, accentColor: `${HASH}14b8a6`,
  },
  'relay-light': {
    bgApp: `${HASH}e9edf2`, bgSurface: `${HASH}f7f9fb`, bgElevated: `${HASH}ffffff`,
    borderSubtle: `${HASH}d9dee5`, borderDefault: `${HASH}c4ccd6`, borderStrong: `${HASH}8892a0`,
    textPrimary: `${HASH}0f1216`, textSecondary: `${HASH}2a323d`, accentColor: `${HASH}0f766e`,
  },
  'high-contrast': {
    bgApp: `${HASH}000000`, bgSurface: `${HASH}000000`, bgElevated: `${HASH}0f1216`,
    borderSubtle: `${HASH}8892a0`, borderDefault: `${HASH}d9dee5`, borderStrong: `${HASH}ffffff`,
    textPrimary: `${HASH}ffffff`, textSecondary: `${HASH}f2f4f7`, accentColor: `${HASH}5eead4`,
  },
};

export const AppearanceTokensCard: React.FC<AppearanceTokensCardProps> = ({
  draft,
  appearance,
  uploading,
  onChangeDraft,
  onUploadFont,
  onClearFont,
}) => {
  const [activeTheme, setActiveTheme] = useState<BuiltInTheme>('relay-dark');

  const currentMap = draft.themeTokens?.[activeTheme] ?? {};
  const merged = { ...THEME_BASELINE_HEX[activeTheme], ...currentMap };
  const primaryContrast = wcagContrastRatio(merged.textPrimary, merged.bgSurface);
  const secondaryContrast = wcagContrastRatio(merged.textSecondary, merged.bgSurface);
  const contrastPasses =
    (primaryContrast === null || primaryContrast >= 4.5) &&
    (secondaryContrast === null || secondaryContrast >= 4.5);

  const setThemeToken = (key: ThemeTokenKey, value: string) => {
    onChangeDraft((prev) => {
      const nextThemeTokens = { ...(prev.themeTokens ?? {}) };
      const nextMap = { ...(nextThemeTokens[activeTheme] ?? {}) };
      if (!value.trim()) {
        delete nextMap[key];
      } else {
        nextMap[key] = value;
      }
      if (Object.keys(nextMap).length === 0) {
        delete nextThemeTokens[activeTheme];
      } else {
        nextThemeTokens[activeTheme] = nextMap;
      }
      return { ...prev, themeTokens: nextThemeTokens };
    });
  };

  return (
    <>
      <section className="appearance-card" aria-labelledby="appearance-tokens-heading">
        <div className="appearance-section-head">
          <h2 id="appearance-tokens-heading">Theme tokens &amp; WCAG contrast</h2>
          <span className={`appearance-wcag-badge ${contrastPasses ? 'appearance-wcag-badge--pass' : 'appearance-wcag-badge--fail'}`}>
            WCAG AA: {primaryContrast?.toFixed(2) ?? '—'}:1 / {secondaryContrast?.toFixed(2) ?? '—'}:1 ({contrastPasses ? 'Pass >= 4.5:1' : 'Fails < 4.5:1'})
          </span>
        </div>
        <p className="appearance-card-note">
          Customize surface, border, text, and accent tokens independently for each built-in Theme. Changes violating WCAG 4.5:1 text contrast are refused before saving.
        </p>

        <div className="appearance-subtabs" role="tablist" aria-label="Theme override tabs">
          {BUILT_IN_THEMES.map((theme) => (
            <button
              key={theme}
              type="button"
              role="tab"
              aria-selected={activeTheme === theme}
              className={`appearance-subtab${activeTheme === theme ? ' appearance-subtab--active' : ''}`}
              onClick={() => setActiveTheme(theme)}
            >
              {THEME_LABELS[theme]}
            </button>
          ))}
        </div>

        <div className="appearance-token-grid">
          {TOKEN_FIELDS.map(({ key, label }) => {
            const rawVal = currentMap[key] ?? '';
            const pickerVal = canonicalHexColour(rawVal) ?? THEME_BASELINE_HEX[activeTheme][key];
            return (
              <div className="appearance-colour-field" key={key}>
                <label htmlFor={`token-${activeTheme}-${key}`}>{label}</label>
                <div className="appearance-colour-controls">
                  <input
                    id={`token-${activeTheme}-${key}`}
                    type="text"
                    value={rawVal}
                    maxLength={7}
                    placeholder={THEME_BASELINE_HEX[activeTheme][key]}
                    onChange={(e) => setThemeToken(key, e.target.value)}
                  />
                  <input
                    type="color"
                    aria-label={`Pick ${label}`}
                    className="appearance-colour-picker"
                    value={pickerVal}
                    onChange={(e) => setThemeToken(key, e.target.value)}
                  />
                </div>
              </div>
            );
          })}
        </div>

        <div className="appearance-density-row">
          <label>
            Corner radius density
            <select
              value={draft.radiusDensity ?? ''}
              onChange={(e) =>
                onChangeDraft((prev) => ({
                  ...prev,
                  radiusDensity: (e.target.value || null) as RadiusDensity | null,
                }))
              }
            >
              <option value="">Built-in default (6 / 12 / 16px)</option>
              <option value="compact">Compact (2 / 4 / 6px)</option>
              <option value="standard">Standard (6 / 12 / 16px)</option>
              <option value="rounded">Rounded (8 / 14 / 20px)</option>
            </select>
          </label>
        </div>
      </section>

      <section className="appearance-card" aria-labelledby="appearance-fonts-heading">
        <h2 id="appearance-fonts-heading">Custom fonts (.woff2)</h2>
        <p className="appearance-card-note">
          Self-hosted WOFF2 fonts only (1 MB max per file, validated by header magic bytes). Compatible with strict self-origin CSP.
        </p>
        <div className="appearance-assets">
          {([
            { kind: 'font-body' as const, title: 'Body sans font (font-body)' },
            { kind: 'font-mono' as const, title: 'Monospace code font (font-mono)' },
          ]).map(({ kind, title }) => {
            const active = appearance.assets[kind];
            return (
              <div className="appearance-asset" key={kind}>
                <div className="appearance-asset-preview">
                  <span>{active ? 'wOF2' : 'Built-in'}</span>
                </div>
                <div>
                  <strong>{title}</strong>
                  <small>
                    {active
                      ? `${Math.ceil(active.byteSize / 1024)} KB · sha256:${active.sha256.slice(0, 12)}`
                      : 'Using built-in IBM Plex font stack'}
                  </small>
                </div>
                <div className="appearance-font-actions">
                  <label className="appearance-upload">
                    <Upload size={16} aria-hidden="true" />
                    {uploading === kind ? 'Uploading...' : active ? `Replace ${kind}` : `Upload ${kind}`}
                    <input
                      type="file"
                      accept=".woff2,font/woff2"
                      disabled={uploading !== null}
                      onChange={(e) => {
                        onUploadFont(kind, e.target.files?.[0]);
                        e.currentTarget.value = '';
                      }}
                    />
                  </label>
                  {active && !active.id.startsWith('brand-dir:') && (
                    <button
                      type="button"
                      className="appearance-button appearance-button--secondary"
                      onClick={() => onClearFont(kind)}
                    >
                      <XCircle size={16} aria-hidden="true" /> Clear
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="appearance-card" aria-labelledby="appearance-footer-heading">
        <h2 id="appearance-footer-heading">Sidebar attribution footer</h2>
        <p className="appearance-card-note">
          Appends an optional legal or brand link beside or beneath the fixed RelayHall wordmark (max 80 chars, https:// URL only).
        </p>
        <div className="appearance-grid">
          <label>
            Footer text
            <input
              value={draft.sidebarFooterText ?? ''}
              maxLength={80}
              placeholder="Acme Corp Imprint"
              onChange={(e) => onChangeDraft((prev) => ({ ...prev, sidebarFooterText: e.target.value || null }))}
            />
          </label>
          <label>
            Footer URL (https://)
            <input
              type="url"
              value={draft.sidebarFooterUrl ?? ''}
              maxLength={2048}
              placeholder="https://example.com/legal"
              onChange={(e) => onChangeDraft((prev) => ({ ...prev, sidebarFooterUrl: e.target.value || null }))}
            />
          </label>
          <label>
            Placement
            <select
              value={draft.sidebarFooterPosition ?? 'beside'}
              onChange={(e) =>
                onChangeDraft((prev) => ({
                  ...prev,
                  sidebarFooterPosition: e.target.value as SidebarFooterPosition,
                }))
              }
            >
              <option value="beside">Beside RelayHall wordmark</option>
              <option value="below">Below RelayHall wordmark</option>
            </select>
          </label>
        </div>
      </section>
    </>
  );
};
