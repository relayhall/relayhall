import type {
  AppearanceRuntimeView,
  RadiusDensity,
  ThemeTokenKey,
} from '../services/appearance';
import type { BuiltInTheme } from './theme';

const STYLE_ELEMENT_ID = 'rh-appearance-v2-tokens';
const CUSTOM_CSS_LINK_ID = 'rh-appearance-custom-css';
const CUSTOM_JS_SCRIPT_ID = 'rh-appearance-custom-js';

const TOKEN_CSS_VAR: Record<ThemeTokenKey, string> = {
  bgApp: '--bg-app',
  bgSurface: '--bg-surface',
  bgElevated: '--bg-elevated',
  borderSubtle: '--border-subtle',
  borderDefault: '--border-default',
  borderStrong: '--border-strong',
  textPrimary: '--text-primary',
  textSecondary: '--text-secondary',
  accentColor: '--accent-color',
};

const RADIUS_VALUES: Record<RadiusDensity, { sm: string; md: string; lg: string }> = {
  compact: { sm: '0.125rem', md: '0.25rem', lg: '0.375rem' },
  standard: { sm: '0.375rem', md: '0.75rem', lg: '1rem' },
  rounded: { sm: '0.5rem', md: '0.875rem', lg: '1.25rem' },
};

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

export function canonicalHexColour(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = HEX.exec(raw.trim());
  if (!match) return null;
  let hex = match[1].toLowerCase();
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return `#${hex}`;
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = channels.map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

export function wcagContrastRatio(a: string, b: string): number | null {
  const ha = canonicalHexColour(a);
  const hb = canonicalHexColour(b);
  if (!ha || !hb) return null;
  const l1 = relativeLuminance(ha);
  const l2 = relativeLuminance(hb);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function canBypassCustomAssets(pathname: string, search: string): {
  skipCustom: boolean;
  safeModeParam: boolean;
  excludedRoute: boolean;
} {
  const normalizedPath = pathname.toLowerCase();
  const excludedRoute =
    normalizedPath.includes('/cli-handoff') ||
    normalizedPath.includes('/auth/cli-handoff');
  const safeModeParam = new URLSearchParams(search).get('safeAppearance') === '1';
  return {
    skipCustom: excludedRoute || safeModeParam,
    safeModeParam,
    excludedRoute,
  };
}

function isSameOriginAssetPath(url: string | null | undefined): url is string {
  return typeof url === 'string' && url.startsWith('/api/appearance/assets/');
}

export function buildRuntimeCss(runtime: AppearanceRuntimeView | null): string {
  if (!runtime) return '';
  const blocks: string[] = [];

  if (isSameOriginAssetPath(runtime.fonts?.bodyUrl)) {
    blocks.push(
      `@font-face { font-family: 'RelayHallCustomSans'; src: url('${runtime.fonts.bodyUrl}') format('woff2'); font-display: swap; }`,
      `:root { --font-body: 'RelayHallCustomSans', 'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }`,
    );
  }
  if (isSameOriginAssetPath(runtime.fonts?.monoUrl)) {
    blocks.push(
      `@font-face { font-family: 'RelayHallCustomMono'; src: url('${runtime.fonts.monoUrl}') format('woff2'); font-display: swap; }`,
      `:root { --font-mono: 'RelayHallCustomMono', 'IBM Plex Mono', ui-monospace, 'Cascadia Mono', 'Courier New', monospace; }`,
    );
  }

  if (runtime.radiusDensity && RADIUS_VALUES[runtime.radiusDensity]) {
    const r = RADIUS_VALUES[runtime.radiusDensity];
    blocks.push(`:root { --radius-sm: ${r.sm}; --radius-md: ${r.md}; --radius-lg: ${r.lg}; }`);
  }

  const themes: BuiltInTheme[] = ['relay-dark', 'relay-light', 'high-contrast'];
  for (const theme of themes) {
    const map = runtime.themeTokens?.[theme];
    if (!map) continue;
    const decls: string[] = [];
    for (const [key, cssVar] of Object.entries(TOKEN_CSS_VAR) as Array<[ThemeTokenKey, string]>) {
      const hex = canonicalHexColour(map[key]);
      if (hex) decls.push(`${cssVar}: ${hex};`);
    }
    if (decls.length > 0) {
      blocks.push(`[data-theme="${theme}"] { ${decls.join(' ')} }`);
    }
  }

  return blocks.join('\n');
}

export function applyAppearanceRuntime(
  runtime: AppearanceRuntimeView | null,
  opts: { authenticated: boolean; pathname: string; search: string },
): void {
  if (typeof document === 'undefined') return;
  const head = document.head;
  if (!head) return;

  const { skipCustom } = canBypassCustomAssets(opts.pathname, opts.search);

  // 1. Standard runtime CSS tokens, radius density, and self-hosted woff2 fonts.
  const cssText = buildRuntimeCss(runtime);
  let styleEl = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (cssText) {
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = STYLE_ELEMENT_ID;
      head.appendChild(styleEl);
    }
    if (styleEl.textContent !== cssText) styleEl.textContent = cssText;
  } else if (styleEl) {
    styleEl.remove();
  }

  // 2. Advanced Custom CSS (skipped on /cli-handoff and ?safeAppearance=1).
  let linkEl = document.getElementById(CUSTOM_CSS_LINK_ID) as HTMLLinkElement | null;
  const cssUrl = !skipCustom && isSameOriginAssetPath(runtime?.customCssUrl) ? runtime.customCssUrl : null;
  if (cssUrl) {
    if (!linkEl) {
      linkEl = document.createElement('link');
      linkEl.id = CUSTOM_CSS_LINK_ID;
      linkEl.rel = 'stylesheet';
      head.appendChild(linkEl);
    }
    if (linkEl.getAttribute('href') !== cssUrl) linkEl.setAttribute('href', cssUrl);
  } else if (linkEl) {
    linkEl.remove();
  }

  // 3. Advanced Custom JS (host-gated, skipped on /cli-handoff, ?safeAppearance=1, and login unless opted in).
  let scriptEl = document.getElementById(CUSTOM_JS_SCRIPT_ID) as HTMLScriptElement | null;
  const allowJs =
    !skipCustom &&
    Boolean(runtime?.customJsEnabled) &&
    isSameOriginAssetPath(runtime?.customJsUrl) &&
    (opts.authenticated || Boolean(runtime?.customJsOnLogin));
  const jsUrl = allowJs ? runtime!.customJsUrl! : null;
  if (jsUrl) {
    if (!scriptEl || scriptEl.getAttribute('src') !== jsUrl) {
      scriptEl?.remove();
      scriptEl = document.createElement('script');
      scriptEl.id = CUSTOM_JS_SCRIPT_ID;
      scriptEl.defer = true;
      scriptEl.setAttribute('src', jsUrl);
      head.appendChild(scriptEl);
    }
  } else if (scriptEl) {
    scriptEl.remove();
  }
}
