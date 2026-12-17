/**
 * Deployment Appearance: singleton configuration, append-only versions and
 * the bounded asset store (RH-DESIGN.6 §5.1/§7).
 */
import { createHash } from 'crypto';
import { Pool, PoolClient } from 'pg';
import { pool } from '../db/connection';
import { canonicalAccent, BuiltInTheme, BUILT_IN_THEMES } from './pluginTheme';
import { AssetRejected, inspectAsset } from '../utils/imageSafety';
import { AuditActor, auditService } from './AuditService';
import { logCaughtWarning } from '../utils/secretSafeLog';
import { stepUpService } from './StepUpService';
import {
  allowedScriptOrigins,
  APPEARANCE_CUSTOM_CSS_STEP_UP_ACTION,
  APPEARANCE_CUSTOM_CSS_CLEAR_STEP_UP_ACTION,
  APPEARANCE_CUSTOM_JS_STEP_UP_ACTION,
  inspectWoff2Font,
  isCustomJsHostEnabled,
  loadHostBrandDirSeed,
  parsePerThemeTokens,
  parseRadiusDensity,
  parseSidebarFooter,
  sanitizeCustomCss,
  validateCustomJs,
  DEFAULT_ORB_BRANDING,
  parseOrbBranding,
  type OrbBranding,
  type PerThemeTokenOverrides,
  type RadiusDensity,
  type SidebarFooterPosition,
} from './AppearanceEnterprise';

export interface AppearanceTransactionContext {
  client: PoolClient;
  actor: AuditActor;
  ledger: Record<string, unknown>;
}

export type ImageAssetKind = 'logo' | 'favicon' | 'mark';
export type UploadableAssetKind = ImageAssetKind | 'font-body' | 'font-mono';
export type AssetKind = UploadableAssetKind | 'custom-css' | 'custom-js';
export type AppearanceVersionReason = 'save' | 'revert' | 'reset' | 'advanced-save' | 'safe-disable';
export type BrandingSource = 'database' | 'brand-dir' | 'built-in';

export const ASSET_KINDS: AssetKind[] = ['logo', 'favicon', 'mark'];
export const UPLOADABLE_ASSET_KINDS: UploadableAssetKind[] = ['logo', 'favicon', 'mark', 'font-body', 'font-mono'];
export const ALL_ASSET_KINDS: AssetKind[] = ['logo', 'favicon', 'mark', 'font-body', 'font-mono', 'custom-css', 'custom-js'];
export const APPEARANCE_LINK_KINDS = ['support', 'contact', 'privacy', 'status', 'custom'] as const;
export type AppearanceLinkKind = typeof APPEARANCE_LINK_KINDS[number];

export function isAssetKind(value: string): value is AssetKind {
  return (ALL_ASSET_KINDS as string[]).includes(value);
}

export function isUploadableAssetKind(value: string): value is UploadableAssetKind {
  return (UPLOADABLE_ASSET_KINDS as string[]).includes(value);
}

/** Audit action for clearing one asset kind. Asset kinds are hyphenated
 * ('custom-css') but audit_events.action only admits [a-z0-9_.], matching the
 * step-up action family ('appearance.custom_css.save'). */
export function appearanceClearAuditAction(
  kind: 'font-body' | 'font-mono' | 'custom-css' | 'custom-js',
): string {
  return `appearance.${kind.replace(/-/g, '_')}.clear`;
}

export interface AppearanceLink {
  kind: AppearanceLinkKind;
  label: string;
  url: string;
}

export interface AppearanceOverrides {
  displayName: string | null;
  loginTitle: string | null;
  loginSubtitle: string | null;
  defaultTheme: BuiltInTheme | null;
  accentColor: string | null;
  description: string | null;
  links: AppearanceLink[];
  teamMarkdown: string | null;
  themeTokens?: PerThemeTokenOverrides;
  radiusDensity?: RadiusDensity | null;
  sidebarFooterText?: string | null;
  sidebarFooterUrl?: string | null;
  sidebarFooterPosition?: SidebarFooterPosition;
  customJsOnLogin?: boolean;
  orbBranding?: OrbBranding;
}

export interface EffectiveAppearance {
  displayName: string;
  loginTitle: string;
  loginSubtitle: string;
  defaultTheme: BuiltInTheme;
  accentColor: string;
  description: string;
  links: AppearanceLink[];
  teamMarkdown: string;
  themeTokens?: PerThemeTokenOverrides;
  radiusDensity?: RadiusDensity | null;
  sidebarFooterText?: string | null;
  sidebarFooterUrl?: string | null;
  sidebarFooterPosition?: SidebarFooterPosition;
  customJsOnLogin?: boolean;
  orbBranding?: OrbBranding;
}

export const BUILT_IN_APPEARANCE: EffectiveAppearance = Object.freeze({
  displayName: 'RelayHall',
  loginTitle: 'Welcome to RelayHall',
  loginSubtitle: 'Your governed work hub',
  defaultTheme: 'relay-dark',
  accentColor: '#14b8a6',
  description: '',
  links: [],
  teamMarkdown: '',
  themeTokens: {},
  radiusDensity: null,
  sidebarFooterText: null,
  sidebarFooterUrl: null,
  sidebarFooterPosition: 'beside',
  customJsOnLogin: false,
  orbBranding: DEFAULT_ORB_BRANDING,
});

export interface StoredAsset {
  id: string;
  kind: AssetKind;
  bytes: Buffer;
  mime: string;
  width: number | null;
  height: number | null;
  byteSize: number;
  sha256: string;
  active: boolean;
  uploadedBy: string | null;
  createdAt: string;
}

export interface AppearanceAssetReference {
  id: string;
  kind: AssetKind;
  mime: string;
  width: number | null;
  height: number | null;
  byteSize: number;
  sha256: string;
  url: string;
}

export interface AppearanceView {
  overrides: AppearanceOverrides;
  effective: EffectiveAppearance;
  assets: Partial<Record<AssetKind, AppearanceAssetReference>>;
  updatedAt: string | null;
  source?: BrandingSource;
  customJsHostEnabled?: boolean;
  allowedScriptOrigins?: string[];
}

export interface AppearanceRuntimeView {
  themeTokens: PerThemeTokenOverrides;
  radiusDensity: RadiusDensity | null;
  sidebarFooterText: string | null;
  sidebarFooterUrl: string | null;
  sidebarFooterPosition: SidebarFooterPosition;
  fonts: { bodyUrl: string | null; monoUrl: string | null };
  customCssUrl: string | null;
  customJsUrl: string | null;
  customJsEnabled: boolean;
  customJsOnLogin: boolean;
  scriptOrigins: string[];
  source: BrandingSource;
  orbBranding: OrbBranding;
}

export interface AppearanceVersion {
  id: string;
  versionNo: number;
  snapshot: AppearanceOverrides;
  assetRefs: Partial<Record<AssetKind, string>>;
  reason: AppearanceVersionReason;
  createdAt: string;
  createdBy: string | null;
}

export class AppearanceValidationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'AppearanceValidationError';
  }
}

const EMPTY_OVERRIDES: AppearanceOverrides = {
  displayName: null,
  loginTitle: null,
  loginSubtitle: null,
  defaultTheme: null,
  accentColor: null,
  description: null,
  links: [],
  teamMarkdown: null,
  themeTokens: {},
  radiusDensity: null,
  sidebarFooterText: null,
  sidebarFooterUrl: null,
  sidebarFooterPosition: 'beside',
  customJsOnLogin: false,
  orbBranding: { ...DEFAULT_ORB_BRANDING },
};

const STRING_LIMITS: Record<'displayName' | 'loginTitle' | 'loginSubtitle' | 'description' | 'teamMarkdown', number> = {
  displayName: 100,
  loginTitle: 120,
  loginSubtitle: 240,
  description: 1000,
  teamMarkdown: 20000,
};

const SURFACES = [
  { name: 'dark surface', value: '#161a20' },
  { name: 'light surface', value: '#f7f9fb' },
];

/** 68b1e12f: per-theme --text-on-fill inks (styles/variables.css). A legal
 *  3:1 UI accent can still carry 4.5:1-failing label ink on text-bearing
 *  accent fills (buttons), so an explicit accent must clear the AA body tier
 *  against the ink of every Theme it can appear in. High-contrast is exempt
 *  by design: the override never applies there (theme.ts scoping). */
const ON_FILL_INKS = [
  { name: 'relay-dark on-fill ink (slate-900)', value: '#0f1216' },
  { name: 'relay-light on-fill ink (white)', value: '#ffffff' },
];

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((value) => value <= 0.04045
    ? value / 12.92
    : Math.pow((value + 0.055) / 1.055, 2.4));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

export function contrastRatio(a: string, b: string): number {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

function nullableText(value: unknown, field: keyof typeof STRING_LIMITS): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') {
    throw new AppearanceValidationError('INVALID_FIELD', `${field} must be a string or null`);
  }
  const canonical = value.trim();
  if (!canonical) return null;
  if (/\u0000/.test(canonical)) {
    throw new AppearanceValidationError('INVALID_FIELD', `${field} contains a forbidden null character`);
  }
  if (canonical.length > STRING_LIMITS[field]) {
    throw new AppearanceValidationError('FIELD_TOO_LONG', `${field} must be ${STRING_LIMITS[field]} characters or fewer`);
  }
  return canonical;
}

function parseLinks(value: unknown): AppearanceLink[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw new AppearanceValidationError('INVALID_LINKS', 'links must be an array of at most 20 links');
  }
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AppearanceValidationError('INVALID_LINK', `links[${index}] must contain label and url`);
    }
    const raw = item as Record<string, unknown>;
    // Rows written before RH-UI.5 had no kind. Their durable meaning is a
    // custom deployment link; new writes must remain inside the closed enum.
    const kind = raw.kind === undefined ? 'custom' : raw.kind;
    if (typeof kind !== 'string' || !(APPEARANCE_LINK_KINDS as readonly string[]).includes(kind)) {
      throw new AppearanceValidationError(
        'INVALID_LINK',
        `links[${index}].kind must be one of: ${APPEARANCE_LINK_KINDS.join(', ')}`
      );
    }
    const label = typeof raw.label === 'string' ? raw.label.trim() : '';
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    if (!label || label.length > 80) {
      throw new AppearanceValidationError('INVALID_LINK', `links[${index}].label must be 1-80 characters`);
    }
    if (!url || url.length > 2048) {
      throw new AppearanceValidationError('INVALID_LINK', `links[${index}].url must be 1-2048 characters`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new AppearanceValidationError('INVALID_LINK', `links[${index}].url must be an absolute http(s) URL`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new AppearanceValidationError('INVALID_LINK', `links[${index}].url must be an absolute http(s) URL`);
    }
    return { kind: kind as AppearanceLinkKind, label, url: parsed.toString() };
  });
}

/** Closed parser used by every write surface (REST, CLI and import). */
export function parseAppearanceOverrides(value: unknown): AppearanceOverrides {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppearanceValidationError('INVALID_APPEARANCE', 'appearance must be an object');
  }
  const input = value as Record<string, unknown>;
  const allowed = new Set([
    'displayName', 'loginTitle', 'loginSubtitle', 'defaultTheme', 'accentColor',
    'description', 'links', 'teamMarkdown',
    'themeTokens', 'radiusDensity', 'sidebarFooterText', 'sidebarFooterUrl',
    'sidebarFooterPosition', 'customJsOnLogin', 'orbBranding',
  ]);
  const unknown = Object.keys(input).filter((key) => !allowed.has(key));
  if (unknown.length) {
    throw new AppearanceValidationError('UNKNOWN_FIELD', `Unknown appearance field(s): ${unknown.join(', ')}`);
  }

  let defaultTheme: BuiltInTheme | null = null;
  if (input.defaultTheme !== undefined && input.defaultTheme !== null && input.defaultTheme !== '') {
    if (typeof input.defaultTheme !== 'string' ||
        !(BUILT_IN_THEMES as readonly string[]).includes(input.defaultTheme)) {
      throw new AppearanceValidationError(
        'INVALID_THEME',
        `defaultTheme must be null or one of: ${BUILT_IN_THEMES.join(', ')}`
      );
    }
    defaultTheme = input.defaultTheme as BuiltInTheme;
  }

  let accentColor: string | null = null;
  if (input.accentColor !== undefined && input.accentColor !== null && input.accentColor !== '') {
    if (typeof input.accentColor !== 'string') {
      throw new AppearanceValidationError('INVALID_ACCENT', 'accentColor must be a hex colour or null');
    }
    accentColor = canonicalAccent(input.accentColor);
    if (!accentColor) {
      throw new AppearanceValidationError('INVALID_ACCENT', 'accentColor must be #rgb or #rrggbb');
    }
    for (const surface of SURFACES) {
      const ratio = contrastRatio(accentColor, surface.value);
      if (ratio < 3) {
        throw new AppearanceValidationError(
          'ACCENT_CONTRAST',
          `accentColor ${accentColor} has ${ratio.toFixed(2)}:1 contrast on the ${surface.name}; 3.00:1 is required`
        );
      }
    }
    // 68b1e12f floor: at least ONE theme ink must clear 4.5:1 on the accent
    // fill — the client picks the passing ink per theme; an accent that fails
    // BOTH inks has no legal text-bearing fill anywhere and is rejected.
    const inkRatios = ON_FILL_INKS.map((ink) => ({ ink, ratio: contrastRatio(accentColor as string, ink.value) }));
    if (!inkRatios.some(({ ratio }) => ratio >= 4.5)) {
      throw new AppearanceValidationError(
        'ACCENT_TEXT_CONTRAST',
        `accentColor ${accentColor} carries no 4.50:1 label ink on text-bearing fills (${inkRatios.map(({ ink, ratio }) => `${ratio.toFixed(2)}:1 vs ${ink.name}`).join('; ')})`
      );
    }
  }

  const themeTokens = parsePerThemeTokens(input.themeTokens, AppearanceValidationError);
  const radiusDensity = parseRadiusDensity(input.radiusDensity, AppearanceValidationError);
  const footer = parseSidebarFooter(
    {
      sidebarFooterText: input.sidebarFooterText,
      sidebarFooterUrl: input.sidebarFooterUrl,
      sidebarFooterPosition: input.sidebarFooterPosition,
    },
    AppearanceValidationError,
  );
  if (input.customJsOnLogin !== undefined && typeof input.customJsOnLogin !== 'boolean') {
    throw new AppearanceValidationError('INVALID_FIELD', 'customJsOnLogin must be a boolean');
  }
  const orbBranding = parseOrbBranding(input.orbBranding, AppearanceValidationError);

  return {
    displayName: nullableText(input.displayName, 'displayName'),
    loginTitle: nullableText(input.loginTitle, 'loginTitle'),
    loginSubtitle: nullableText(input.loginSubtitle, 'loginSubtitle'),
    defaultTheme,
    accentColor,
    description: nullableText(input.description, 'description'),
    links: parseLinks(input.links),
    teamMarkdown: nullableText(input.teamMarkdown, 'teamMarkdown'),
    themeTokens,
    radiusDensity,
    sidebarFooterText: footer.sidebarFooterText,
    sidebarFooterUrl: footer.sidebarFooterUrl,
    sidebarFooterPosition: footer.sidebarFooterPosition,
    customJsOnLogin: input.customJsOnLogin === true,
    orbBranding,
  };
}

function safeRowOrbBranding(raw: unknown): OrbBranding {
  try {
    return parseOrbBranding(raw, AppearanceValidationError);
  } catch {
    return { ...DEFAULT_ORB_BRANDING };
  }
}

function rowToOverrides(row?: any): AppearanceOverrides {
  if (!row) return { ...EMPTY_OVERRIDES, links: [], orbBranding: { ...DEFAULT_ORB_BRANDING } };
  return {
    displayName: row.display_name ?? null,
    loginTitle: row.login_title ?? null,
    loginSubtitle: row.login_subtitle ?? null,
    defaultTheme: row.default_theme ?? null,
    accentColor: row.accent_color ?? null,
    description: row.description ?? null,
    links: parseLinks(row.links),
    teamMarkdown: row.team_markdown ?? null,
    themeTokens: row.theme_tokens && typeof row.theme_tokens === 'object' ? (row.theme_tokens as PerThemeTokenOverrides) : {},
    radiusDensity: (row.radius_density as RadiusDensity | null) ?? null,
    sidebarFooterText: row.sidebar_footer_text ?? null,
    sidebarFooterUrl: row.sidebar_footer_url ?? null,
    sidebarFooterPosition: (row.sidebar_footer_position as SidebarFooterPosition) ?? 'beside',
    customJsOnLogin: row.custom_js_on_login === true,
    orbBranding: safeRowOrbBranding(row.orb_branding),
  };
}

function effectiveAppearance(overrides: AppearanceOverrides): EffectiveAppearance {
  return {
    displayName: overrides.displayName ?? BUILT_IN_APPEARANCE.displayName,
    loginTitle: overrides.loginTitle ?? BUILT_IN_APPEARANCE.loginTitle,
    loginSubtitle: overrides.loginSubtitle ?? BUILT_IN_APPEARANCE.loginSubtitle,
    defaultTheme: overrides.defaultTheme ?? BUILT_IN_APPEARANCE.defaultTheme,
    accentColor: overrides.accentColor ?? BUILT_IN_APPEARANCE.accentColor,
    description: overrides.description ?? BUILT_IN_APPEARANCE.description,
    links: overrides.links,
    teamMarkdown: overrides.teamMarkdown ?? BUILT_IN_APPEARANCE.teamMarkdown,
    themeTokens: overrides.themeTokens ?? {},
    radiusDensity: overrides.radiusDensity ?? null,
    sidebarFooterText: overrides.sidebarFooterText ?? null,
    sidebarFooterUrl: overrides.sidebarFooterUrl ?? null,
    sidebarFooterPosition: overrides.sidebarFooterPosition ?? 'beside',
    customJsOnLogin: overrides.customJsOnLogin === true,
    orbBranding: overrides.orbBranding ?? { ...DEFAULT_ORB_BRANDING },
  };
}

function parseBrandDirSeedSafe(raw: Record<string, unknown>): AppearanceOverrides | null {
  try {
    return parseAppearanceOverrides(raw);
  } catch (err) {
    logCaughtWarning('[Appearance] Ignoring invalid brand.json entry:', err);
    return null;
  }
}

function mergeWithSeed(db: AppearanceOverrides, seed: AppearanceOverrides): AppearanceOverrides {
  return {
    displayName: db.displayName ?? seed.displayName,
    loginTitle: db.loginTitle ?? seed.loginTitle,
    loginSubtitle: db.loginSubtitle ?? seed.loginSubtitle,
    defaultTheme: db.defaultTheme ?? seed.defaultTheme,
    accentColor: db.accentColor ?? seed.accentColor,
    description: db.description ?? seed.description,
    links: db.links.length > 0 ? db.links : seed.links,
    teamMarkdown: db.teamMarkdown ?? seed.teamMarkdown,
    themeTokens: Object.keys(db.themeTokens ?? {}).length > 0 ? db.themeTokens : seed.themeTokens,
    radiusDensity: db.radiusDensity ?? seed.radiusDensity ?? null,
    sidebarFooterText: db.sidebarFooterText ?? seed.sidebarFooterText ?? null,
    sidebarFooterUrl: db.sidebarFooterUrl ?? seed.sidebarFooterUrl ?? null,
    sidebarFooterPosition: db.sidebarFooterText ? (db.sidebarFooterPosition ?? 'beside') : (seed.sidebarFooterPosition ?? db.sidebarFooterPosition ?? 'beside'),
    customJsOnLogin: db.customJsOnLogin ?? false,
    orbBranding:
      db.orbBranding && (db.orbBranding.mode !== 'default' || (db.orbBranding.colors && db.orbBranding.colors.length > 0))
        ? db.orbBranding
        : (seed.orbBranding ?? db.orbBranding ?? { ...DEFAULT_ORB_BRANDING }),
  };
}

function rowToAsset(row: any): StoredAsset {
  return {
    id: row.id,
    kind: row.kind,
    bytes: row.bytes,
    mime: row.mime,
    width: row.width,
    height: row.height,
    byteSize: row.byte_size,
    sha256: row.sha256,
    active: row.active,
    uploadedBy: row.uploaded_by ?? null,
    createdAt: row.created_at,
  };
}

function assetReference(asset: StoredAsset): AppearanceAssetReference {
  return {
    id: asset.id,
    kind: asset.kind,
    mime: asset.mime,
    width: asset.width,
    height: asset.height,
    byteSize: asset.byteSize,
    sha256: asset.sha256,
    url: `/api/appearance/assets/${asset.kind}/${asset.sha256}`,
  };
}

function rowToVersion(row: any): AppearanceVersion {
  return {
    id: row.id,
    versionNo: row.version_no,
    snapshot: row.snapshot as AppearanceOverrides,
    assetRefs: row.asset_refs ?? {},
    reason: row.reason,
    createdAt: row.created_at,
    createdBy: row.created_by ?? null,
  };
}

export class AppearanceService {
  private pool = pool;

  async get(queryable: Pick<Pool, 'query'> | PoolClient = this.pool): Promise<AppearanceView> {
    const [appearanceResult, assetResult] = await Promise.all([
      queryable.query('SELECT * FROM appearances WHERE singleton = TRUE LIMIT 1'),
      queryable.query('SELECT * FROM appearance_assets WHERE active ORDER BY kind'),
    ]);
    const row = appearanceResult.rows[0];
    const seed = loadHostBrandDirSeed();
    const dbOverrides = rowToOverrides(row);
    const seedOverrides = seed.active ? parseBrandDirSeedSafe(seed.overrides) : null;
    const overrides = seedOverrides ? mergeWithSeed(dbOverrides, seedOverrides) : dbOverrides;
    const assets: Partial<Record<AssetKind, AppearanceAssetReference>> = {};
    for (const [fontKind, fontSeed] of Object.entries(seed.fonts)) {
      if (!fontSeed) continue;
      assets[fontKind as AssetKind] = {
        id: `brand-dir:${fontKind}`,
        kind: fontKind as AssetKind,
        mime: 'font/woff2',
        width: null,
        height: null,
        byteSize: fontSeed.byteSize,
        sha256: fontSeed.sha256,
        url: `/api/appearance/assets/${fontKind}/${fontSeed.sha256}`,
      };
    }
    for (const assetRow of assetResult.rows) {
      const asset = rowToAsset(assetRow);
      assets[asset.kind] = assetReference(asset);
    }
    const source: BrandingSource = row ? 'database' : seed.active ? 'brand-dir' : 'built-in';
    return {
      overrides,
      effective: effectiveAppearance(overrides),
      assets,
      updatedAt: row?.updated_at ?? null,
      source,
      customJsHostEnabled: isCustomJsHostEnabled(),
      allowedScriptOrigins: allowedScriptOrigins(),
    };
  }

  /** One-time compatibility import. A pre-existing Appearance row always wins. */
  async importLegacyDisplayName(displayName: string | null): Promise<boolean> {
    if (!displayName) return false;
    const overrides = parseAppearanceOverrides({ displayName });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.lock(client);
      const existing = await client.query('SELECT id FROM appearances WHERE singleton = TRUE LIMIT 1');
      if (existing.rows[0]) {
        await client.query('COMMIT');
        return false;
      }
      await this.storeOverrides(client, overrides, null);
      const version = await this.appendVersion(client, 'save', overrides, {}, null);
      await client.query('COMMIT');
      return Boolean(version.id);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async save(
    input: unknown,
    updatedBy: string | null,
    within?: AppearanceTransactionContext,
  ): Promise<{ appearance: AppearanceView; version: AppearanceVersion }> {
    const overrides = parseAppearanceOverrides(input);
    const res = await this.writeVersion('save', overrides, updatedBy, undefined, within);
    if (within) {
      await auditService.record(
        {
          action: 'appearance.save',
          actor: within.actor,
          resourceType: 'appearance',
          resourceId: 'singleton',
          outcome: 'success',
          metadata: { versionNo: res.version.versionNo, ...within.ledger },
        },
        within.client,
      );
    }
    return res;
  }

  async reset(
    updatedBy: string | null,
    within?: AppearanceTransactionContext,
  ): Promise<{ appearance: AppearanceView; version: AppearanceVersion }> {
    const res = await this.writeVersion('reset', { ...EMPTY_OVERRIDES, links: [] }, updatedBy, {}, within);
    if (within) {
      await auditService.record(
        {
          action: 'appearance.reset',
          actor: within.actor,
          resourceType: 'appearance',
          resourceId: 'singleton',
          outcome: 'success',
          metadata: { versionNo: res.version.versionNo, ...within.ledger },
        },
        within.client,
      );
    }
    return res;
  }

  async revert(
    versionNo: number,
    updatedBy: string | null,
    within?: AppearanceTransactionContext,
  ): Promise<{ appearance: AppearanceView; version: AppearanceVersion }> {
    if (!Number.isSafeInteger(versionNo) || versionNo < 1) {
      throw new AppearanceValidationError('INVALID_VERSION', 'version number must be a positive integer');
    }
    // Card bc847bd0: appearance_versions.version_no is a PostgreSQL integer; a
    // number past it reached the read and answered 500 (22003).
    if (versionNo > 2147483647) {
      throw new AppearanceValidationError('INVALID_VERSION', 'version number must be a positive integer up to 2147483647');
    }
    const client = within ? within.client : await this.pool.connect();
    try {
      if (!within) await client.query('BEGIN');
      await this.lock(client);
      const found = await client.query(
        'SELECT * FROM appearance_versions WHERE version_no = $1 LIMIT 1',
        [versionNo]
      );
      if (!found.rows[0]) {
        throw new AppearanceValidationError('VERSION_NOT_FOUND', `Appearance version ${versionNo} was not found`);
      }
      const source = rowToVersion(found.rows[0]);
      const overrides = parseAppearanceOverrides(source.snapshot);
      await this.storeOverrides(client, overrides, updatedBy);
      await this.restoreAssetRefs(client, source.assetRefs);
      const appended = await this.appendVersion(client, 'revert', overrides, source.assetRefs, updatedBy);
      const appearance = await this.get(client);
      if (within) {
        await auditService.record(
          {
            action: 'appearance.revert',
            actor: within.actor,
            resourceType: 'appearance',
            resourceId: 'singleton',
            outcome: 'success',
            metadata: { revertedToVersionNo: versionNo, versionNo: appended.versionNo, ...within.ledger },
          },
          within.client,
        );
      } else {
        await client.query('COMMIT');
      }
      return { appearance, version: appended };
    } catch (error) {
      if (!within) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!within) client.release();
    }
  }

  async listVersions(limit = 100): Promise<AppearanceVersion[]> {
    const bounded = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 100, 500));
    const result = await this.pool.query(
      'SELECT * FROM appearance_versions ORDER BY version_no DESC LIMIT $1',
      [bounded]
    );
    return result.rows.map(rowToVersion);
  }

  private async writeVersion(
    reason: 'save' | 'reset',
    overrides: AppearanceOverrides,
    updatedBy: string | null,
    forcedAssetRefs?: Partial<Record<AssetKind, string>>,
    within?: AppearanceTransactionContext,
  ): Promise<{ appearance: AppearanceView; version: AppearanceVersion }> {
    const client = within ? within.client : await this.pool.connect();
    try {
      if (!within) await client.query('BEGIN');
      await this.lock(client);
      await this.storeOverrides(client, overrides, updatedBy);
      if (forcedAssetRefs) await this.restoreAssetRefs(client, forcedAssetRefs);
      const refs = forcedAssetRefs ?? await this.captureAssetRefs(client);
      const version = await this.appendVersion(client, reason, overrides, refs, updatedBy);
      const appearance = await this.get(client);
      if (!within) await client.query('COMMIT');
      return { appearance, version };
    } catch (error) {
      if (!within) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!within) client.release();
    }
  }

  private async lock(client: PoolClient): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('relayhall:appearance'))");
  }

  private async storeOverrides(
    client: PoolClient,
    overrides: AppearanceOverrides,
    updatedBy: string | null
  ): Promise<void> {
    await client.query(
      `INSERT INTO appearances
         (singleton, display_name, login_title, login_subtitle, default_theme,
          accent_color, description, links, team_markdown,
          theme_tokens, radius_density, sidebar_footer_text, sidebar_footer_url,
          sidebar_footer_position, custom_js_on_login, orb_branding, updated_by)
       VALUES (TRUE, $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10, $11, $12, $13, $14, $15::jsonb, $16)
       ON CONFLICT (singleton) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         login_title = EXCLUDED.login_title,
         login_subtitle = EXCLUDED.login_subtitle,
         default_theme = EXCLUDED.default_theme,
         accent_color = EXCLUDED.accent_color,
         description = EXCLUDED.description,
         links = EXCLUDED.links,
         team_markdown = EXCLUDED.team_markdown,
         theme_tokens = EXCLUDED.theme_tokens,
         radius_density = EXCLUDED.radius_density,
         sidebar_footer_text = EXCLUDED.sidebar_footer_text,
         sidebar_footer_url = EXCLUDED.sidebar_footer_url,
         sidebar_footer_position = EXCLUDED.sidebar_footer_position,
         custom_js_on_login = EXCLUDED.custom_js_on_login,
         orb_branding = EXCLUDED.orb_branding,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [
        overrides.displayName,
        overrides.loginTitle,
        overrides.loginSubtitle,
        overrides.defaultTheme,
        overrides.accentColor,
        overrides.description,
        JSON.stringify(overrides.links),
        overrides.teamMarkdown,
        JSON.stringify(overrides.themeTokens ?? {}),
        overrides.radiusDensity ?? null,
        overrides.sidebarFooterText ?? null,
        overrides.sidebarFooterUrl ?? null,
        overrides.sidebarFooterPosition ?? 'beside',
        overrides.customJsOnLogin === true,
        JSON.stringify(overrides.orbBranding ?? DEFAULT_ORB_BRANDING),
        updatedBy,
      ]
    );
  }

  private async captureAssetRefs(client: PoolClient): Promise<Partial<Record<AssetKind, string>>> {
    const result = await client.query('SELECT id, kind FROM appearance_assets WHERE active ORDER BY kind');
    const refs: Partial<Record<AssetKind, string>> = {};
    for (const row of result.rows) refs[row.kind as AssetKind] = row.id;
    return refs;
  }

  private async restoreAssetRefs(
    client: PoolClient,
    refs: Partial<Record<AssetKind, string>>
  ): Promise<void> {
    const entries = Object.entries(refs).filter((entry): entry is [AssetKind, string] =>
      isAssetKind(entry[0]) && typeof entry[1] === 'string'
    );
    if (entries.length !== Object.keys(refs).length) {
      throw new AppearanceValidationError('INVALID_VERSION', 'Appearance version has invalid asset references');
    }
    await client.query('UPDATE appearance_assets SET active = FALSE WHERE active');
    for (const [kind, id] of entries) {
      const restored = await client.query(
        'UPDATE appearance_assets SET active = TRUE WHERE id = $1 AND kind = $2 RETURNING id',
        [id, kind]
      );
      if (!restored.rows[0]) {
        throw new AppearanceValidationError('VERSION_ASSET_MISSING', `Appearance version references a missing ${kind} asset`);
      }
    }
  }

  private async appendVersion(
    client: PoolClient,
    reason: AppearanceVersionReason,
    snapshot: AppearanceOverrides,
    refs: Partial<Record<AssetKind, string>>,
    createdBy: string | null
  ): Promise<AppearanceVersion> {
    const inserted = await client.query(
      `INSERT INTO appearance_versions (version_no, snapshot, asset_refs, reason, created_by)
       VALUES ((SELECT COALESCE(MAX(version_no), 0) + 1 FROM appearance_versions),
               $1::jsonb, $2::jsonb, $3, $4)
       RETURNING *`,
      [JSON.stringify(snapshot), JSON.stringify(refs), reason, createdBy]
    );
    return rowToVersion(inserted.rows[0]);
  }

  async putAsset(
    kind: AssetKind,
    uploaded: Buffer,
    updatedBy: string | null,
    within?: AppearanceTransactionContext,
  ): Promise<StoredAsset> {
    const inspected: { bytes: Buffer; mime: string; width: number | null; height: number | null } =
      kind === 'font-body' || kind === 'font-mono'
        ? inspectWoff2Font(uploaded, AppearanceValidationError)
        : kind === 'custom-css'
          ? sanitizeCustomCss(uploaded.toString('utf8'), AppearanceValidationError)
          : kind === 'custom-js'
            ? validateCustomJs(uploaded.toString('utf8'), AppearanceValidationError)
            : inspectAsset(uploaded, { kind });
    const sha256 = createHash('sha256').update(inspected.bytes).digest('hex');
    const client: PoolClient = within ? within.client : await this.pool.connect();
    try {
      if (!within) await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('relayhall:appearance'))");
      await client.query('UPDATE appearance_assets SET active = FALSE WHERE kind = $1 AND active', [kind]);
      const inserted = await client.query(
        `INSERT INTO appearance_assets
           (kind, bytes, mime, width, height, byte_size, sha256, active, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)
         RETURNING *`,
        [kind, inspected.bytes, inspected.mime, inspected.width, inspected.height,
          inspected.bytes.length, sha256, updatedBy]
      );
      const overridesResult = await client.query('SELECT * FROM appearances WHERE singleton = TRUE LIMIT 1');
      const snapshot = rowToOverrides(overridesResult.rows[0]);
      const refs = await this.captureAssetRefs(client);
      const version = await this.appendVersion(client, 'save', snapshot, refs, updatedBy);
      const asset = rowToAsset(inserted.rows[0]);
      if (within) {
        await auditService.record(
          {
            action: 'appearance.asset.put',
            actor: within.actor,
            resourceType: 'appearance',
            resourceId: 'singleton',
            outcome: 'success',
            metadata: {
              kind,
              assetId: asset.id,
              sha256: asset.sha256,
              versionNo: version.versionNo,
              ...within.ledger,
            },
          },
          within.client,
        );
      } else {
        await client.query('COMMIT');
      }
      return asset;
    } catch (error) {
      if (!within) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!within) client.release();
    }
  }

  async getActiveAsset(kind: AssetKind): Promise<StoredAsset | null> {
    const result = await this.pool.query(
      'SELECT * FROM appearance_assets WHERE kind = $1 AND active LIMIT 1',
      [kind]
    );
    return result.rows.length ? rowToAsset(result.rows[0]) : null;
  }

  async getAssetByIdForRoot(id: string): Promise<StoredAsset | null> {
    const result = await this.pool.query('SELECT * FROM appearance_assets WHERE id = $1', [id]);
    return result.rows.length ? rowToAsset(result.rows[0]) : null;
  }

  async listAssetHistoryForRoot(kind: AssetKind): Promise<StoredAsset[]> {
    const result = await this.pool.query(
      'SELECT * FROM appearance_assets WHERE kind = $1 ORDER BY created_at DESC',
      [kind]
    );
    return result.rows.map(rowToAsset);
  }

  async getRuntimeView(): Promise<AppearanceRuntimeView> {
    const view = await this.get();
    const customJsEnabled = isCustomJsHostEnabled();
    return {
      themeTokens: view.effective.themeTokens ?? {},
      radiusDensity: view.effective.radiusDensity ?? null,
      sidebarFooterText: view.effective.sidebarFooterText ?? null,
      sidebarFooterUrl: view.effective.sidebarFooterUrl ?? null,
      sidebarFooterPosition: view.effective.sidebarFooterPosition ?? 'beside',
      fonts: {
        bodyUrl: view.assets['font-body']?.url ?? null,
        monoUrl: view.assets['font-mono']?.url ?? null,
      },
      customCssUrl: view.assets['custom-css']?.url ?? null,
      customJsUrl: customJsEnabled ? (view.assets['custom-js']?.url ?? null) : null,
      customJsEnabled,
      customJsOnLogin: customJsEnabled && view.effective.customJsOnLogin === true,
      scriptOrigins: allowedScriptOrigins(),
      source: view.source ?? 'built-in',
      orbBranding: view.effective.orbBranding ?? { ...DEFAULT_ORB_BRANDING },
    };
  }

  async getOrbBranding(): Promise<OrbBranding> {
    try {
      const view = await this.get();
      return view.effective.orbBranding ?? { ...DEFAULT_ORB_BRANDING };
    } catch (err) {
      logCaughtWarning('[Appearance] getOrbBranding failed, using default:', err);
      return { ...DEFAULT_ORB_BRANDING };
    }
  }

  async saveAdvancedCode(input: {
    kind: 'custom-css' | 'custom-js';
    code: unknown;
    principalId: string;
    stepUpToken: unknown;
    authMethod?: string;
    customJsOnLogin?: boolean;
    actor: AuditActor;
  }): Promise<{ appearance: AppearanceView; asset: StoredAsset; version: AppearanceVersion }> {
    const inspected =
      input.kind === 'custom-css'
        ? sanitizeCustomCss(input.code, AppearanceValidationError)
        : validateCustomJs(input.code, AppearanceValidationError);
    if (typeof input.stepUpToken !== 'string' || !input.stepUpToken) {
      throw new AppearanceValidationError('STEP_UP_REQUIRED', 'Single-use step-up token is required');
    }
    const action = input.kind === 'custom-css' ? APPEARANCE_CUSTOM_CSS_STEP_UP_ACTION : APPEARANCE_CUSTOM_JS_STEP_UP_ACTION;
    const sha256 = createHash('sha256').update(inspected.bytes).digest('hex');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.lock(client);
      const evidence = await stepUpService.consume(client, {
        token: input.stepUpToken,
        principalId: input.principalId,
        action,
        targetId: 'singleton',
        authMethod: input.authMethod,
      });
      await client.query('UPDATE appearance_assets SET active = FALSE WHERE kind = $1 AND active', [input.kind]);
      const inserted = await client.query(
        `INSERT INTO appearance_assets
           (kind, bytes, mime, width, height, byte_size, sha256, active, uploaded_by)
         VALUES ($1, $2, $3, NULL, NULL, $4, $5, TRUE, $6)
         RETURNING *`,
        [input.kind, inspected.bytes, inspected.mime, inspected.bytes.length, sha256, input.principalId],
      );
      if (input.kind === 'custom-js' && typeof input.customJsOnLogin === 'boolean') {
        const current = await this.get(client);
        await this.storeOverrides(client, { ...current.overrides, customJsOnLogin: input.customJsOnLogin }, input.principalId);
      }
      const latestRows = await client.query('SELECT * FROM appearances WHERE singleton = TRUE LIMIT 1');
      const snapshot = rowToOverrides(latestRows.rows[0]);
      const refs = await this.captureAssetRefs(client);
      const version = await this.appendVersion(client, 'advanced-save', snapshot, refs, input.principalId);
      const asset = rowToAsset(inserted.rows[0]);
      await auditService.record(
        {
          action,
          actor: input.actor,
          resourceType: 'appearance',
          resourceId: 'singleton',
          outcome: 'success',
          metadata: {
            kind: input.kind,
            assetId: asset.id,
            sha256: asset.sha256,
            versionNo: version.versionNo,
            stepUpTokenId: evidence.tokenId,
            stepUpMethod: evidence.method,
          },
        },
        client,
      );
      const appearance = await this.get(client);
      await client.query('COMMIT');
      return { appearance, asset, version };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async clearAsset(
    kind: 'font-body' | 'font-mono' | 'custom-css' | 'custom-js',
    updatedBy: string | null,
    actor?: AuditActor,
    stepUp?: { principalId: string; stepUpToken: unknown; authMethod?: string },
  ): Promise<AppearanceView> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.lock(client);
      let stepUpEvidence: Record<string, unknown> | undefined;
      if (kind === 'custom-css') {
        const principalId = stepUp?.principalId ?? updatedBy ?? '';
        const token = typeof stepUp?.stepUpToken === 'string' ? stepUp.stepUpToken : '';
        const evidence = await stepUpService.consume(client, {
          token,
          principalId,
          action: APPEARANCE_CUSTOM_CSS_CLEAR_STEP_UP_ACTION,
          targetId: 'singleton',
          authMethod: stepUp?.authMethod,
        });
        if (evidence) stepUpEvidence = { stepUpTokenId: evidence.tokenId, stepUpMethod: evidence.method };
      }
      await client.query('UPDATE appearance_assets SET active = FALSE WHERE kind = $1 AND active', [kind]);
      if (kind === 'custom-js') {
        await client.query('UPDATE appearances SET custom_js_on_login = FALSE, updated_by = $1, updated_at = NOW() WHERE singleton = TRUE', [updatedBy]);
      }
      const latestRows = await client.query('SELECT * FROM appearances WHERE singleton = TRUE LIMIT 1');
      const snapshot = rowToOverrides(latestRows.rows[0]);
      const refs = await this.captureAssetRefs(client);
      const reason: AppearanceVersionReason = kind === 'custom-css' || kind === 'custom-js' ? 'safe-disable' : 'save';
      const version = await this.appendVersion(client, reason, snapshot, refs, updatedBy);
      if (actor) {
        await auditService.record(
          {
            // audit_events.action is CHECK-constrained to ^[a-z][a-z0-9_.]{2,127}$
            // (migration 087), so the hyphenated asset kind must not reach it:
            // 'appearance.custom-css.clear' violated the constraint, rolled the
            // whole clear back and answered 500 (RELAYHAL-55).
            action: appearanceClearAuditAction(kind),
            actor,
            resourceType: 'appearance',
            resourceId: 'singleton',
            outcome: 'success',
            metadata: { kind, versionNo: version.versionNo, ...(stepUpEvidence ?? {}) },
          },
          client,
        );
      }
      const appearance = await this.get(client);
      await client.query('COMMIT');
      return appearance;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export const appearanceService = new AppearanceService();
export { AssetRejected };
