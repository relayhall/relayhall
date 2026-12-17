/**
 * Enterprise Branding & Appearance v2 helpers (E1534 / 56a1a803):
 * per-theme token overrides + WCAG AA contrast validation, radius density,
 * sidebar footer validation, WOFF2 inspection, strict CSS sanitization,
 * host-flagged custom JS validation, and read-only RELAYHALL_BRAND_DIR loading.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { BUILT_IN_THEMES, type BuiltInTheme } from './pluginTheme';
import { logCaughtWarning } from '../utils/secretSafeLog';

export const RADIUS_DENSITIES = ['compact', 'standard', 'rounded'] as const;
export type RadiusDensity = (typeof RADIUS_DENSITIES)[number];

export const SIDEBAR_FOOTER_POSITIONS = ['beside', 'below'] as const;
export type SidebarFooterPosition = (typeof SIDEBAR_FOOTER_POSITIONS)[number];

export const THEME_OVERRIDE_TOKEN_KEYS = [
  'bgApp',
  'bgSurface',
  'bgElevated',
  'borderSubtle',
  'borderDefault',
  'borderStrong',
  'textPrimary',
  'textSecondary',
  'accentColor',
] as const;
export type ThemeOverrideTokenKey = (typeof THEME_OVERRIDE_TOKEN_KEYS)[number];
export type ThemeTokenMap = Partial<Record<ThemeOverrideTokenKey, string>>;
export type PerThemeTokenOverrides = Partial<Record<BuiltInTheme, ThemeTokenMap>>;

export const MAX_FONT_BYTES = 1024 * 1024;
export const MAX_ADVANCED_CODE_BYTES = 64 * 1024;
export const APPEARANCE_CUSTOM_CSS_STEP_UP_ACTION = 'appearance.custom_css.save';
export const APPEARANCE_CUSTOM_CSS_CLEAR_STEP_UP_ACTION = 'appearance.custom_css.clear';
export const APPEARANCE_CUSTOM_JS_STEP_UP_ACTION = 'appearance.custom_js.save';

export const RADIUS_DENSITY_VALUES: Record<RadiusDensity, { sm: string; md: string; lg: string }> = {
  compact: { sm: '2px', md: '4px', lg: '6px' },
  standard: { sm: '6px', md: '12px', lg: '16px' },
  rounded: { sm: '8px', md: '14px', lg: '20px' },
};

export const THEME_BASELINE_HEX: Record<BuiltInTheme, Record<ThemeOverrideTokenKey, string>> = {
  'relay-dark': {
    bgApp: '#0a0d11',
    bgSurface: '#0f1216',
    bgElevated: '#161a20',
    borderSubtle: '#222831',
    borderDefault: '#303844',
    borderStrong: '#465161',
    textPrimary: '#f2f4f7',
    textSecondary: '#b6bec9',
    accentColor: '#14b8a6',
  },
  'relay-light': {
    bgApp: '#e9edf2',
    bgSurface: '#f7f9fb',
    bgElevated: '#ffffff',
    borderSubtle: '#d9dee5',
    borderDefault: '#c4ccd6',
    borderStrong: '#8892a0',
    textPrimary: '#0f1216',
    textSecondary: '#2a323d',
    accentColor: '#0f766e',
  },
  'high-contrast': {
    bgApp: '#000000',
    bgSurface: '#000000',
    bgElevated: '#0f1216',
    borderSubtle: '#8892a0',
    borderDefault: '#d9dee5',
    borderStrong: '#ffffff',
    textPrimary: '#ffffff',
    textSecondary: '#f2f4f7',
    accentColor: '#5eead4',
  },
};

export type AppearanceErrorCtor = new (code: string, message: string) => Error;

function lum(hex: string): number {
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = ch.map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

export function wcagContrast(a: string, b: string): number {
  const l1 = lum(a);
  const l2 = lum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function canonicalHex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw.trim());
  if (!m) return null;
  let h = m[1].toLowerCase();
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return `#${h}`;
}

export function parsePerThemeTokens(
  raw: unknown,
  ValidationError: AppearanceErrorCtor,
): PerThemeTokenOverrides {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('INVALID_THEME_TOKENS', 'themeTokens must be an object keyed by built-in theme');
  }
  const result: PerThemeTokenOverrides = {};
  const allowedThemes = new Set<string>(BUILT_IN_THEMES);
  const allowedKeys = new Set<string>(THEME_OVERRIDE_TOKEN_KEYS);

  for (const [themeKey, themeVal] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowedThemes.has(themeKey)) {
      throw new ValidationError('INVALID_THEME_TOKENS', `Unknown theme key in themeTokens: ${themeKey}`);
    }
    if (themeVal === undefined || themeVal === null) continue;
    if (typeof themeVal !== 'object' || Array.isArray(themeVal)) {
      throw new ValidationError('INVALID_THEME_TOKENS', `themeTokens.${themeKey} must be an object`);
    }
    const tokens: ThemeTokenMap = {};
    for (const [tokenKey, tokenVal] of Object.entries(themeVal as Record<string, unknown>)) {
      if (!allowedKeys.has(tokenKey)) {
        throw new ValidationError('INVALID_THEME_TOKENS', `Unknown token ${tokenKey} in themeTokens.${themeKey}`);
      }
      if (tokenVal === null || tokenVal === undefined || tokenVal === '') continue;
      const hex = canonicalHex(tokenVal);
      if (!hex) {
        throw new ValidationError(
          'INVALID_THEME_TOKENS',
          `themeTokens.${themeKey}.${tokenKey} must be a valid #rgb or #rrggbb hex colour`,
        );
      }
      tokens[tokenKey as ThemeOverrideTokenKey] = hex;
    }

    if (Object.keys(tokens).length > 0) {
      const merged = { ...THEME_BASELINE_HEX[themeKey as BuiltInTheme], ...tokens };
      const grounds = [
        { name: 'bgApp', value: merged.bgApp },
        { name: 'bgSurface', value: merged.bgSurface },
        { name: 'bgElevated', value: merged.bgElevated },
      ];
      for (const inkKey of ['textPrimary', 'textSecondary'] as const) {
        for (const ground of grounds) {
          const ratio = wcagContrast(merged[inkKey], ground.value);
          if (ratio < 4.5) {
            throw new ValidationError(
              'TOKEN_CONTRAST',
              `${themeKey}.${inkKey} (${merged[inkKey]}) has ${ratio.toFixed(2)}:1 contrast on ${ground.name} (${ground.value}); 4.50:1 is required`,
            );
          }
        }
      }
      if (tokens.borderDefault) {
        const ratio = wcagContrast(tokens.borderDefault, merged.bgSurface);
        if (ratio < 3.0) {
          throw new ValidationError(
            'TOKEN_CONTRAST',
            `${themeKey}.borderDefault (${tokens.borderDefault}) has ${ratio.toFixed(2)}:1 contrast on bgSurface; 3.00:1 is required`,
          );
        }
      }
      if (tokens.borderStrong) {
        const ratio = wcagContrast(tokens.borderStrong, merged.bgSurface);
        if (ratio < 3.0) {
          throw new ValidationError(
            'TOKEN_CONTRAST',
            `${themeKey}.borderStrong (${tokens.borderStrong}) has ${ratio.toFixed(2)}:1 contrast on bgSurface; 3.00:1 is required`,
          );
        }
      }
      if (tokens.accentColor) {
        for (const ground of [merged.bgApp, merged.bgSurface]) {
          const ratio = wcagContrast(tokens.accentColor, ground);
          if (ratio < 3.0) {
            throw new ValidationError(
              'TOKEN_CONTRAST',
              `${themeKey}.accentColor (${tokens.accentColor}) has ${ratio.toFixed(2)}:1 contrast on surface; 3.00:1 is required`,
            );
          }
        }
        const darkInk = wcagContrast(tokens.accentColor, '#0f1216');
        const lightInk = wcagContrast(tokens.accentColor, '#ffffff');
        if (Math.max(darkInk, lightInk) < 4.5) {
          throw new ValidationError(
            'TOKEN_CONTRAST',
            `${themeKey}.accentColor (${tokens.accentColor}) has no 4.50:1 label ink on text-bearing fills`,
          );
        }
      }
      result[themeKey as BuiltInTheme] = tokens;
    }
  }
  return result;
}

export function parseRadiusDensity(
  value: unknown,
  ValidationError: AppearanceErrorCtor,
): RadiusDensity | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !(RADIUS_DENSITIES as readonly string[]).includes(value)) {
    throw new ValidationError(
      'INVALID_RADIUS_DENSITY',
      `radiusDensity must be null or one of: ${RADIUS_DENSITIES.join(', ')}`,
    );
  }
  return value as RadiusDensity;
}

export function parseSidebarFooter(
  input: {
    sidebarFooterText?: unknown;
    sidebarFooterUrl?: unknown;
    sidebarFooterPosition?: unknown;
  },
  ValidationError: AppearanceErrorCtor,
): {
  sidebarFooterText: string | null;
  sidebarFooterUrl: string | null;
  sidebarFooterPosition: SidebarFooterPosition;
} {
  let textVal: string | null = null;
  if (input.sidebarFooterText !== undefined && input.sidebarFooterText !== null && input.sidebarFooterText !== '') {
    if (typeof input.sidebarFooterText !== 'string' || /\u0000/.test(input.sidebarFooterText)) {
      throw new ValidationError('INVALID_FIELD', 'sidebarFooterText must be a valid string');
    }
    const trimmed = input.sidebarFooterText.trim();
    if (trimmed.length > 80) {
      throw new ValidationError('FIELD_TOO_LONG', 'sidebarFooterText must be 80 characters or fewer');
    }
    textVal = trimmed || null;
  }

  let urlVal: string | null = null;
  if (input.sidebarFooterUrl !== undefined && input.sidebarFooterUrl !== null && input.sidebarFooterUrl !== '') {
    if (typeof input.sidebarFooterUrl !== 'string' || input.sidebarFooterUrl.length > 2048) {
      throw new ValidationError('INVALID_FIELD', 'sidebarFooterUrl must be an https:// URL up to 2048 characters');
    }
    const trimmed = input.sidebarFooterUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new ValidationError('INVALID_FIELD', 'sidebarFooterUrl must be an https:// URL');
    }
    if (parsed.protocol !== 'https:') {
      throw new ValidationError('INVALID_FIELD', 'sidebarFooterUrl must use https://');
    }
    urlVal = parsed.toString();
  }

  let position: SidebarFooterPosition = 'beside';
  if (
    input.sidebarFooterPosition !== undefined &&
    input.sidebarFooterPosition !== null &&
    input.sidebarFooterPosition !== ''
  ) {
    if (
      typeof input.sidebarFooterPosition !== 'string' ||
      !(SIDEBAR_FOOTER_POSITIONS as readonly string[]).includes(input.sidebarFooterPosition)
    ) {
      throw new ValidationError('INVALID_FIELD', 'sidebarFooterPosition must be beside or below');
    }
    position = input.sidebarFooterPosition as SidebarFooterPosition;
  }

  return { sidebarFooterText: textVal, sidebarFooterUrl: urlVal, sidebarFooterPosition: position };
}

export function inspectWoff2Font(
  bytes: Buffer,
  ValidationError: AppearanceErrorCtor,
): { bytes: Buffer; mime: 'font/woff2'; width: null; height: null } {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new ValidationError('EMPTY_UPLOAD', 'Font upload is empty');
  }
  if (bytes.length > MAX_FONT_BYTES) {
    throw new ValidationError('FILE_TOO_LARGE', 'Font files must be 1 MB or smaller');
  }
  if (
    bytes.length < 44 ||
    bytes[0] !== 0x77 ||
    bytes[1] !== 0x4f ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x32
  ) {
    throw new ValidationError('UNSUPPORTED_FORMAT', 'Only valid .woff2 (wOF2) font files are accepted');
  }
  return { bytes: Buffer.from(bytes), mime: 'font/woff2', width: null, height: null };
}

function extractCssUrlTargets(css: string): string[] {
  const lower = css.toLowerCase();
  const targets: string[] = [];
  let pos = 0;
  while (pos < lower.length) {
    const start = lower.indexOf('url(', pos);
    if (start === -1) break;
    let i = start + 4;
    while (i < css.length && /\s/.test(css[i])) i += 1;
    let quote = '';
    if (i < css.length && (css[i] === "'" || css[i] === '"')) {
      quote = css[i];
      i += 1;
    }
    const targetStart = i;
    let valid = true;
    while (i < css.length) {
      const ch = css[i];
      if (quote) {
        if (ch === quote) break;
        if (ch === ')' || ch === "'" || ch === '"') { valid = false; break; }
      } else if (ch === ')') {
        break;
      } else if (ch === "'" || ch === '"') {
        valid = false;
        break;
      }
      i += 1;
    }
    if (i >= css.length) break;
    if (!valid) {
      const nested = lower.indexOf('url(', start + 4);
      pos = nested !== -1 && nested < i ? nested : i + 1;
      continue;
    }
    const targetEnd = i;
    if (quote) {
      i += 1;
      while (i < css.length && /\s/.test(css[i])) i += 1;
      if (i >= css.length) break;
      if (css[i] !== ')') {
        const nested = lower.indexOf('url(', start + 4);
        pos = nested !== -1 && nested < i ? nested : i + 1;
        continue;
      }
    }
    targets.push(css.slice(targetStart, targetEnd).trim());
    pos = i + 1;
  }
  return targets;
}

function stripXmlCommentsLinear(rawSvg: string, ValidationError: AppearanceErrorCtor): string {
  let out = '';
  let cursor = 0;
  while (cursor < rawSvg.length) {
    const open = rawSvg.indexOf('<!--', cursor);
    if (open === -1) {
      out += rawSvg.slice(cursor);
      break;
    }
    out += rawSvg.slice(cursor, open);
    const close = rawSvg.indexOf('-->', open + 4);
    if (close === -1) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg contains malformed XML comments');
    }
    const nestedOpen = rawSvg.indexOf('<!--', open + 4);
    if (nestedOpen !== -1 && nestedOpen < close) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg contains malformed XML comments');
    }
    cursor = close + 3;
  }
  return out.trim();
}

export function sanitizeCustomCss(
  rawCss: unknown,
  ValidationError: AppearanceErrorCtor,
): { bytes: Buffer; mime: 'text/css'; width: null; height: null } {
  if (typeof rawCss !== 'string') {
    throw new ValidationError('INVALID_CUSTOM_CSS', 'Custom CSS must be a UTF-8 string');
  }
  if (/\u0000/.test(rawCss)) {
    throw new ValidationError('INVALID_CUSTOM_CSS', 'Custom CSS cannot contain null bytes');
  }
  const trimmed = rawCss.trim();
  if (!trimmed) {
    throw new ValidationError('INVALID_CUSTOM_CSS', 'Custom CSS cannot be empty');
  }
  const byteLen = Buffer.byteLength(trimmed, 'utf8');
  if (byteLen > MAX_ADVANCED_CODE_BYTES) {
    throw new ValidationError('FILE_TOO_LARGE', 'Custom CSS must be 64 KB or smaller');
  }

  const forbiddenPatterns: Array<[RegExp, string]> = [
    [/<\/?style\b|<\/?script\b|[<>]/i, 'Custom CSS may not contain HTML or angle brackets'],
    [/@import\b/i, '@import rules are forbidden in Custom CSS'],
    [/@namespace\b/i, '@namespace rules are forbidden in Custom CSS'],
    [/@charset\b/i, '@charset rules are forbidden in Custom CSS'],
    [/expression\s*\(/i, 'CSS expression() calls are forbidden'],
    [/-moz-binding\s*:/i, '-moz-binding directives are forbidden'],
    [/behavior\s*:/i, 'behavior directives are forbidden'],
    [/javascript\s*:/i, 'javascript: URLs are forbidden'],
    [/vbscript\s*:/i, 'vbscript: URLs are forbidden'],
  ];
  for (const [pattern, message] of forbiddenPatterns) {
    if (pattern.test(trimmed)) {
      throw new ValidationError('UNSAFE_CUSTOM_CSS', message);
    }
  }

  for (const target of extractCssUrlTargets(trimmed)) {
    if (!target.startsWith('/api/appearance/assets/')) {
      throw new ValidationError(
        'UNSAFE_CUSTOM_CSS',
        'url() in Custom CSS may reference only same-origin /api/appearance/assets/ URLs',
      );
    }
  }

  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '{') depth += 1;
    else if (trimmed[i] === '}') {
      depth -= 1;
      if (depth < 0) {
        throw new ValidationError('INVALID_CUSTOM_CSS', 'Custom CSS contains unmatched closing brace');
      }
    }
  }
  if (depth !== 0) {
    throw new ValidationError('INVALID_CUSTOM_CSS', 'Custom CSS contains unclosed brace');
  }

  return { bytes: Buffer.from(trimmed, 'utf8'), mime: 'text/css', width: null, height: null };
}

export function isCustomJsHostEnabled(): boolean {
  return process.env.RELAYHALL_APPEARANCE_CUSTOM_JS_ENABLED === 'true';
}

export function allowedScriptOrigins(): string[] {
  const raw = process.env.RELAYHALL_APPEARANCE_SCRIPT_ORIGINS ?? '';
  if (!raw.trim()) return [];
  const origins: string[] = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:') origins.push(parsed.origin);
    } catch {
      // Ignore malformed origin config safely (fail closed).
    }
  }
  return origins;
}

export function validateCustomJs(
  rawJs: unknown,
  ValidationError: AppearanceErrorCtor,
): { bytes: Buffer; mime: 'application/javascript'; width: null; height: null } {
  if (!isCustomJsHostEnabled()) {
    throw new ValidationError(
      'CUSTOM_JS_HOST_DISABLED',
      'Custom JS requires host environment flag RELAYHALL_APPEARANCE_CUSTOM_JS_ENABLED=true',
    );
  }
  if (typeof rawJs !== 'string') {
    throw new ValidationError('INVALID_CUSTOM_JS', 'Custom JS must be a UTF-8 string');
  }
  if (/\u0000/.test(rawJs)) {
    throw new ValidationError('INVALID_CUSTOM_JS', 'Custom JS cannot contain null bytes');
  }
  const trimmed = rawJs.trim();
  if (!trimmed) {
    throw new ValidationError('INVALID_CUSTOM_JS', 'Custom JS cannot be empty');
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_ADVANCED_CODE_BYTES) {
    throw new ValidationError('FILE_TOO_LARGE', 'Custom JS must be 64 KB or smaller');
  }
  return { bytes: Buffer.from(trimmed, 'utf8'), mime: 'application/javascript', width: null, height: null };
}

export interface BrandDirSeed {
  active: boolean;
  overrides: Record<string, unknown>;
  fonts: Partial<Record<'font-body' | 'font-mono', { bytes: Buffer; sha256: string; byteSize: number }>>;
}

export function loadHostBrandDirSeed(): BrandDirSeed {
  const dir = process.env.RELAYHALL_BRAND_DIR?.trim();
  if (!dir) return { active: false, overrides: {}, fonts: {} };
  try {
    const resolved = path.resolve(dir);
    let overrides: Record<string, unknown> = {};
    const brandJsonPath = path.join(resolved, 'brand.json');
    if (fs.existsSync(brandJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(brandJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        overrides = parsed as Record<string, unknown>;
      }
    }
    const fonts: BrandDirSeed['fonts'] = {};
    for (const [kind, filename] of [
      ['font-body', 'font-body.woff2'],
      ['font-mono', 'font-mono.woff2'],
    ] as const) {
      const fullPath = path.join(resolved, filename);
      if (fs.existsSync(fullPath)) {
        const buf = fs.readFileSync(fullPath);
        if (buf.length >= 44 && buf.length <= MAX_FONT_BYTES && buf.toString('latin1', 0, 4) === 'wOF2') {
          fonts[kind] = {
            bytes: buf,
            sha256: createHash('sha256').update(buf).digest('hex'),
            byteSize: buf.length,
          };
        }
      }
    }
    return {
      active: Object.keys(overrides).length > 0 || Object.keys(fonts).length > 0,
      overrides,
      fonts,
    };
  } catch (err) {
    logCaughtWarning('[Appearance] RELAYHALL_BRAND_DIR read ignored:', err);
    return { active: false, overrides: {}, fonts: {} };
  }
}

export const ORB_BRANDING_MODES = ['default', 'text', 'svg'] as const;
export type OrbBrandingMode = (typeof ORB_BRANDING_MODES)[number];

export interface OrbBranding {
  mode: OrbBrandingMode;
  text: string | null;
  svg: string | null;
  colors: string[] | null;
}

export const DEFAULT_ORB_BRANDING: OrbBranding = Object.freeze({
  mode: 'default',
  text: null,
  svg: null,
  colors: null,
});

export const MAX_ORB_SVG_BYTES = 32768;

const ALLOWED_ORB_SVG_TAGS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'polygon', 'polyline', 'line',
]);

const FORBIDDEN_ORB_SVG_PATTERNS: Array<[RegExp, string]> = [
  [/<!DOCTYPE\b/i, 'Orb SVG must not contain <!DOCTYPE'],
  [/<!ENTITY\b/i, 'Orb SVG must not contain <!ENTITY'],
  [/<!\[CDATA\[/i, 'Orb SVG must not contain CDATA sections'],
  [/<\?/, 'Orb SVG must not contain processing instructions'],
  [/<\/?script\b/i, 'Orb SVG must not contain <script>'],
  [/<\/?style\b/i, 'Orb SVG must not contain <style>'],
  [/<\/?foreignObject\b/i, 'Orb SVG must not contain <foreignObject>'],
  [/<\/?image\b/i, 'Orb SVG must not contain <image>'],
  [/<\/?use\b/i, 'Orb SVG must not contain <use>'],
  [/<\/?text\b/i, 'Orb SVG must not contain <text>'],
  [/<\/?tspan\b/i, 'Orb SVG must not contain <tspan>'],
  [/<\/?a(?=\s|>|\/|$)/i, 'Orb SVG must not contain <a>'],
  [/<\/?animate/i, 'Orb SVG must not contain <animate*>'],
  [/<\/?set\b/i, 'Orb SVG must not contain <set>'],
  [/<\/?filter\b/i, 'Orb SVG must not contain <filter>'],
  [/<\/?fe[a-z0-9_-]*/i, 'Orb SVG must not contain <fe*> filter primitives'],
  [/<\/?iframe\b/i, 'Orb SVG must not contain <iframe>'],
  [/<\/?object\b/i, 'Orb SVG must not contain <object>'],
  [/<\/?embed\b/i, 'Orb SVG must not contain <embed>'],
  [/(?:^|[\s/])on[a-z0-9_-]*\s*=/i, 'Orb SVG must not contain event handler attributes'],
  [/(?:^|[\s/])(?:xlink:)?href\s*=/i, 'Orb SVG must not contain href or xlink:href attributes'],
  [/javascript\s*:/i, 'Orb SVG must not contain javascript: URIs'],
  [/data\s*:/i, 'Orb SVG must not contain data: URIs'],
  [/url\s*\(/i, 'Orb SVG must not contain url() references'],
];

function validatePureGeometryOrbSvg(rawSvg: unknown, ValidationError: AppearanceErrorCtor): string {
  if (typeof rawSvg !== 'string') {
    throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg must be an SVG string');
  }
  if (/\u0000/.test(rawSvg)) {
    throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg cannot contain null bytes');
  }
  const trimmed = rawSvg.trim();
  if (!trimmed) {
    throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg cannot be empty');
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_ORB_SVG_BYTES) {
    throw new ValidationError('INVALID_ORB_BRANDING', `orbBranding.svg must be ${MAX_ORB_SVG_BYTES} bytes or smaller`);
  }
  for (const [pattern, message] of FORBIDDEN_ORB_SVG_PATTERNS) {
    if (pattern.test(trimmed)) {
      throw new ValidationError('INVALID_ORB_BRANDING', message);
    }
  }
  const cleaned = stripXmlCommentsLinear(trimmed, ValidationError);
  if (cleaned.includes('<!--') || cleaned.includes('-->')) {
    throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg contains malformed XML comments');
  }
  for (const [pattern, message] of FORBIDDEN_ORB_SVG_PATTERNS) {
    if (pattern.test(cleaned)) {
      throw new ValidationError('INVALID_ORB_BRANDING', message);
    }
  }
  if (!/^<svg(?:\s|>|\/)/i.test(cleaned)) {
    throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg must have a single root <svg> element');
  }

  const tagRegex = /<([^<>]*)>/g;
  const stack: string[] = [];
  let elementCount = 0;
  let rootClosedAtEnd = false;
  let rootAttrs = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(cleaned)) !== null) {
    const between = cleaned.slice(lastIndex, match.index);
    if (/[<>]/.test(between) || (stack.length === 0 && between.trim().length > 0)) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg contains malformed markup outside root <svg>');
    }
    if (rootClosedAtEnd) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg must contain a single root <svg> element');
    }
    lastIndex = tagRegex.lastIndex;
    const inner = match[1].trim();
    if (!inner || inner.startsWith('!') || inner.startsWith('?')) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg contains disallowed XML/markup directives');
    }
    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim().toLowerCase();
      const expected = stack.pop();
      if (!expected || expected !== closeName) {
        throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg contains mismatched closing tags');
      }
      if (stack.length === 0) rootClosedAtEnd = true;
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1).trim() : inner;
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)(?:\s+([\s\S]*))?$/.exec(body);
    if (!nameMatch) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg contains an invalid tag');
    }
    const tagName = nameMatch[1].toLowerCase();
    if (!ALLOWED_ORB_SVG_TAGS.has(tagName)) {
      throw new ValidationError('INVALID_ORB_BRANDING', `orbBranding.svg tag <${tagName}> is not in the pure-geometry allowlist`);
    }
    if (elementCount === 0 && tagName !== 'svg') {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg root tag must be <svg>');
    }
    if (elementCount === 0) {
      rootAttrs = nameMatch[2] ?? '';
    }
    elementCount += 1;
    if (elementCount > 512) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg exceeds maximum 512 elements');
    }
    if (selfClosing) {
      if (stack.length === 0) rootClosedAtEnd = true;
    } else {
      stack.push(tagName);
    }
  }

  if (lastIndex === 0 || stack.length !== 0 || !rootClosedAtEnd || cleaned.slice(lastIndex).trim().length > 0) {
    throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg must be a single balanced <svg> document');
  }

  const vbMatch = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(rootAttrs);
  const vbRaw = vbMatch ? (vbMatch[1] ?? vbMatch[2] ?? '') : '';
  const vbParts = vbRaw.trim().split(/[\s,]+/);
  if (vbParts.length !== 4 || vbParts.some((p) => !/^-?(?:\d+\.?\d*|\.\d+)$/.test(p))) {
    throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg requires a numeric 4-value viewBox');
  }
  const nums = vbParts.map(Number);
  if (!nums.every(Number.isFinite) || nums[2] <= 0 || nums[3] <= 0) {
    throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.svg viewBox width and height must be positive');
  }

  return trimmed;
}

export function parseOrbBranding(
  raw: unknown,
  ValidationError: AppearanceErrorCtor,
): OrbBranding {
  if (raw === undefined || raw === null) {
    return { ...DEFAULT_ORB_BRANDING };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding must be an object');
  }
  const input = raw as Record<string, unknown>;
  const allowedKeys = new Set(['mode', 'text', 'svg', 'colors']);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new ValidationError('INVALID_ORB_BRANDING', `Unknown orbBranding field: ${key}`);
    }
  }
  if (Object.keys(input).length === 0) {
    return { ...DEFAULT_ORB_BRANDING };
  }

  const modeRaw = input.mode === undefined ? 'default' : input.mode;
  if (typeof modeRaw !== 'string' || !(ORB_BRANDING_MODES as readonly string[]).includes(modeRaw)) {
    throw new ValidationError('INVALID_ORB_BRANDING', `orbBranding.mode must be one of: ${ORB_BRANDING_MODES.join(', ')}`);
  }
  const mode = modeRaw as OrbBrandingMode;

  let colors: string[] | null = null;
  if (input.colors !== undefined && input.colors !== null) {
    if (!Array.isArray(input.colors) || input.colors.length < 1 || input.colors.length > 4) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.colors must be null or 1-4 hex colours');
    }
    colors = input.colors.map((entry) => {
      const hex = canonicalHex(entry);
      if (!hex) {
        throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.colors entries must be valid #rgb or #rrggbb hex colours');
      }
      return hex;
    });
  }

  if (mode === 'default') {
    return { mode: 'default', text: null, svg: null, colors };
  }
  if (mode === 'text') {
    if (typeof input.text !== 'string' || /[\u0000-]/.test(input.text)) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.text must be 1-12 non-control characters');
    }
    const trimmedText = input.text.trim();
    if (trimmedText.length < 1 || trimmedText.length > 12) {
      throw new ValidationError('INVALID_ORB_BRANDING', 'orbBranding.text must be 1-12 characters');
    }
    return { mode: 'text', text: trimmedText, svg: null, colors };
  }

  const validSvg = validatePureGeometryOrbSvg(input.svg, ValidationError);
  return { mode: 'svg', text: null, svg: validSvg, colors };
}
