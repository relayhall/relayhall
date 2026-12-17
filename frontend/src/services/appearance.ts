import { authenticatedFetch } from '../utils/auth';
import type { BuiltInTheme } from '../utils/theme';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

export type ImageAssetKind = 'logo' | 'favicon' | 'mark';
export type UploadableAssetKind = ImageAssetKind | 'font-body' | 'font-mono';
export type AssetKind = UploadableAssetKind | 'custom-css' | 'custom-js';
export type RadiusDensity = 'compact' | 'standard' | 'rounded';
export type SidebarFooterPosition = 'beside' | 'below';
export type BrandingSource = 'database' | 'brand-dir' | 'built-in';
export type OrbBrandingMode = 'default' | 'text' | 'svg';

export interface OrbBranding {
  mode: OrbBrandingMode;
  text: string | null;
  svg: string | null;
  colors: string[] | null;
}

export const DEFAULT_ORB_BRANDING: OrbBranding = {
  mode: 'default',
  text: null,
  svg: null,
  colors: null,
};

export type ThemeTokenKey =
  | 'bgApp'
  | 'bgSurface'
  | 'bgElevated'
  | 'borderSubtle'
  | 'borderDefault'
  | 'borderStrong'
  | 'textPrimary'
  | 'textSecondary'
  | 'accentColor';

export type PerThemeTokenOverrides = Partial<Record<BuiltInTheme, Partial<Record<ThemeTokenKey, string>>>>;

export const APPEARANCE_LINK_KINDS = ['support', 'contact', 'privacy', 'status', 'custom'] as const;
export type AppearanceLinkKind = typeof APPEARANCE_LINK_KINDS[number];
export interface AppearanceLink { kind: AppearanceLinkKind; label: string; url: string }
export interface AppearanceInfo {
  displayName: string | null;
  description: string;
  links: AppearanceLink[];
  teamMarkdown: string;
}

export function parseAppearanceInfo(value: unknown): AppearanceInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Deployment information is unavailable');
  }
  const item = value as Record<string, unknown>;
  if (
    (item.displayName !== null && typeof item.displayName !== 'string') ||
    typeof item.description !== 'string' ||
    typeof item.teamMarkdown !== 'string' ||
    !Array.isArray(item.links) ||
    item.links.some((link) => !link || typeof link !== 'object' || Array.isArray(link) ||
      typeof (link as Record<string, unknown>).kind !== 'string' ||
      !APPEARANCE_LINK_KINDS.includes((link as Record<string, unknown>).kind as AppearanceLinkKind) ||
      typeof (link as Record<string, unknown>).label !== 'string' ||
      typeof (link as Record<string, unknown>).url !== 'string')
  ) {
    throw new Error('Deployment information is unavailable');
  }
  return {
    displayName: item.displayName as string | null,
    description: item.description,
    teamMarkdown: item.teamMarkdown,
    links: item.links as AppearanceLink[],
  };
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
export interface EffectiveAppearance extends Omit<AppearanceOverrides, 'displayName' | 'loginTitle' | 'loginSubtitle' | 'defaultTheme' | 'accentColor' | 'description' | 'teamMarkdown'> {
  displayName: string;
  loginTitle: string;
  loginSubtitle: string;
  defaultTheme: BuiltInTheme;
  accentColor: string;
  description: string;
  teamMarkdown: string;
}
export interface AppearanceAsset {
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
  assets: Partial<Record<AssetKind, AppearanceAsset>>;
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
  orbBranding?: OrbBranding;
}
export interface AppearanceVersion {
  id: string;
  versionNo: number;
  snapshot: AppearanceOverrides;
  assetRefs: Partial<Record<AssetKind, string>>;
  reason: 'save' | 'revert' | 'reset' | 'advanced-save' | 'safe-disable';
  createdAt: string;
  createdBy: string | null;
}

async function bodyOrError(response: Response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    throw new Error(data.message || data.error || `Appearance request failed (${response.status})`);
  }
  return data.data;
}

export async function loadAppearance(): Promise<AppearanceView> {
  return bodyOrError(await authenticatedFetch(`${API_BASE}/appearance`));
}

export async function loadAppearanceInfo(signal?: AbortSignal): Promise<AppearanceInfo> {
  return parseAppearanceInfo(await bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/info`, {
    cache: 'no-store',
    signal,
  })));
}

export async function saveAppearance(overrides: AppearanceOverrides): Promise<AppearanceView> {
  const result = await bodyOrError(await authenticatedFetch(`${API_BASE}/appearance`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(overrides),
  }));
  return result.appearance;
}

export async function resetAppearance(): Promise<AppearanceView> {
  const result = await bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/reset`, { method: 'POST' }));
  return result.appearance;
}

export async function listAppearanceVersions(): Promise<AppearanceVersion[]> {
  return bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/versions`));
}

export async function revertAppearance(versionNo: number): Promise<AppearanceView> {
  const result = await bodyOrError(await authenticatedFetch(
    `${API_BASE}/appearance/versions/${versionNo}/revert`, { method: 'POST' }
  ));
  return result.appearance;
}

export async function uploadAppearanceAsset(kind: UploadableAssetKind, file: File): Promise<AppearanceAsset> {
  const form = new FormData();
  form.append('asset', file);
  return bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/assets/${kind}`, {
    method: 'POST', body: form,
  }));
}

export async function clearAppearanceFont(kind: 'font-body' | 'font-mono'): Promise<AppearanceView> {
  const result = await bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/assets/${kind}`, {
    method: 'DELETE',
  }));
  return result.appearance;
}

export async function loadAppearanceRuntime(): Promise<AppearanceRuntimeView | null> {
  try {
    return await bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/runtime`, { cache: 'no-store' }));
  } catch {
    return null;
  }
}

export async function saveCustomCss(input: { cssText: string; stepUpToken: string }): Promise<{ appearance: AppearanceView }> {
  return bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/custom-css`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }));
}

export async function clearCustomCss(input: { stepUpToken: string }): Promise<{ appearance: AppearanceView }> {
  return bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/custom-css`, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      'X-Step-Up-Token': input.stepUpToken,
    },
    body: JSON.stringify(input),
  }));
}

/** The stored text of the active Custom CSS or JS, so the Advanced editors open on what is live. */
export async function loadAdvancedAssetText(url: string): Promise<string | null> {
  if (!/^\/api\/appearance\/assets\/custom-(?:css|js)\/[a-f0-9]{64}$/.test(url)) return null;
  const response = await authenticatedFetch(url, { cache: 'no-store', redirect: 'error' });
  return response.ok ? response.text() : null;
}

export async function saveCustomJs(input: { jsText: string; includeLogin: boolean; stepUpToken: string }): Promise<{ appearance: AppearanceView }> {
  return bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/custom-js`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }));
}

export async function clearCustomJs(): Promise<{ appearance: AppearanceView }> {
  return bodyOrError(await authenticatedFetch(`${API_BASE}/appearance/custom-js`, { method: 'DELETE' }));
}
