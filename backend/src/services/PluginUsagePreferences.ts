/**
 * Validated per-Account preferences for usage-quota plugins (sidebar account/connector
 * filtering and reversible shared-account deduplication).
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { PluginSettingsError } from './PluginSettingsSchema';

export type SidebarSelectionMode = 'all' | 'selected' | 'none';

export interface MergedAccountPoolPreference {
  id: string;
  label?: string;
  primaryKey: string;
  memberKeys: string[];
  confirmed: boolean;
}

export interface UsagePreferences {
  sidebarSelection: {
    mode: SidebarSelectionMode;
    selectedKeys: string[];
  };
  dedup: {
    mergedPools: MergedAccountPoolPreference[];
    separateKeys: string[];
    dismissedMatchKeys: string[];
  };
}

const DEFAULT_PREFERENCES: UsagePreferences = {
  sidebarSelection: { mode: 'all', selectedKeys: [] },
  dedup: { mergedPools: [], separateKeys: [], dismissedMatchKeys: [] },
};

const POOL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const MODES: readonly SidebarSelectionMode[] = ['all', 'selected', 'none'];

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanStringList(raw: unknown, field: string, maxItems = 200): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) {
    throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', `${field} must be a list of at most ${maxItems} entries`, field);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 256 || CONTROL_RE.test(item)) {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', `${field} contains an invalid entry`, field);
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function cleanMergedPools(raw: unknown): MergedAccountPoolPreference[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 64) {
    throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'dedup.mergedPools must be a list of at most 64 pools', 'usagePreferences');
  }
  const ids = new Set<string>();
  const out: MergedAccountPoolPreference[] = [];
  for (const entry of raw) {
    if (!plainObject(entry)) {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'Invalid merged pool entry', 'usagePreferences');
    }
    for (const k of Object.keys(entry)) {
      if (!['id', 'label', 'primaryKey', 'memberKeys', 'confirmed'].includes(k)) {
        throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', `Unknown merged pool field: ${k}`, 'usagePreferences');
      }
    }
    if (typeof entry.id !== 'string' || !POOL_ID_RE.test(entry.id) || ids.has(entry.id)) {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'Invalid or duplicate merged pool id', 'usagePreferences');
    }
    ids.add(entry.id);
    const memberKeys = cleanStringList(entry.memberKeys, 'dedup.mergedPools.memberKeys', 20);
    if (memberKeys.length < 2) {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'A merged pool needs at least two sources', 'usagePreferences');
    }
    if (typeof entry.primaryKey !== 'string' || !memberKeys.includes(entry.primaryKey)) {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'primaryKey must be one of memberKeys', 'usagePreferences');
    }
    if (entry.confirmed !== undefined && typeof entry.confirmed !== 'boolean') {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'confirmed must be a boolean', 'usagePreferences');
    }
    let label: string | undefined;
    if (entry.label !== undefined && entry.label !== null) {
      if (typeof entry.label !== 'string' || entry.label.trim().length === 0 || entry.label.length > 80 || CONTROL_RE.test(entry.label)) {
        throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'Invalid merged pool label', 'usagePreferences');
      }
      label = entry.label.trim();
    }
    out.push({
      id: entry.id,
      ...(label ? { label } : {}),
      primaryKey: entry.primaryKey,
      memberKeys,
      confirmed: entry.confirmed ?? true,
    });
  }
  return out;
}

export function defaultUsagePreferences(): UsagePreferences {
  return {
    sidebarSelection: { mode: 'all', selectedKeys: [] },
    dedup: { mergedPools: [], separateKeys: [], dismissedMatchKeys: [] },
  };
}

export function validateUsagePreferences(input: unknown): UsagePreferences {
  if (!plainObject(input)) {
    throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'usagePreferences must be an object', 'usagePreferences');
  }
  for (const key of Object.keys(input)) {
    if (key !== 'sidebarSelection' && key !== 'dedup') {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', `Unknown usagePreferences field: ${key}`, 'usagePreferences');
    }
  }
  const rawSel = input.sidebarSelection;
  let sidebarSelection = { ...DEFAULT_PREFERENCES.sidebarSelection, selectedKeys: [] as string[] };
  if (rawSel !== undefined) {
    if (!plainObject(rawSel)) {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'sidebarSelection must be an object', 'usagePreferences');
    }
    for (const k of Object.keys(rawSel)) {
      if (k !== 'mode' && k !== 'selectedKeys') {
        throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', `Unknown sidebarSelection field: ${k}`, 'usagePreferences');
      }
    }
    const mode = rawSel.mode ?? 'all';
    if (typeof mode !== 'string' || !MODES.includes(mode as SidebarSelectionMode)) {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'sidebarSelection.mode must be all, selected, or none', 'usagePreferences');
    }
    const selectedKeys = cleanStringList(rawSel.selectedKeys, 'sidebarSelection.selectedKeys', 200);
    sidebarSelection = { mode: mode as SidebarSelectionMode, selectedKeys: mode === 'selected' ? selectedKeys : mode === 'none' ? [] : selectedKeys };
  }

  const rawDedup = input.dedup;
  let dedup: UsagePreferences['dedup'] = { mergedPools: [], separateKeys: [], dismissedMatchKeys: [] };
  if (rawDedup !== undefined) {
    if (!plainObject(rawDedup)) {
      throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', 'dedup must be an object', 'usagePreferences');
    }
    for (const k of Object.keys(rawDedup)) {
      if (!['mergedPools', 'separateKeys', 'dismissedMatchKeys'].includes(k)) {
        throw new PluginSettingsError(400, 'PLUGIN_SETTINGS_INVALID', `Unknown dedup field: ${k}`, 'usagePreferences');
      }
    }
    dedup = {
      mergedPools: cleanMergedPools(rawDedup.mergedPools),
      separateKeys: cleanStringList(rawDedup.separateKeys, 'dedup.separateKeys', 200),
      dismissedMatchKeys: cleanStringList(rawDedup.dismissedMatchKeys, 'dedup.dismissedMatchKeys', 200),
    };
  }

  return { sidebarSelection, dedup };
}

export function normalizeStoredUsagePreferences(raw: unknown): UsagePreferences {
  if (!plainObject(raw)) return defaultUsagePreferences();
  try {
    return validateUsagePreferences(raw);
  } catch {
    return defaultUsagePreferences();
  }
}

export class PluginUsagePreferencesService {
  async get(
    pluginName: string,
    accountId: string | null,
    db: Queryable = pool,
  ): Promise<UsagePreferences> {
    if (!accountId) return defaultUsagePreferences();
    const res = await db.query(
      'SELECT preferences FROM plugin_usage_preferences WHERE plugin_name = $1 AND account_principal_id = $2::uuid',
      [pluginName, accountId],
    );
    if (!res.rows[0]) return defaultUsagePreferences();
    return normalizeStoredUsagePreferences(res.rows[0].preferences);
  }

  async save(
    input: {
      pluginName: string;
      accountId: string;
      preferences: UsagePreferences;
      actor: AuditActor;
    },
    db: Queryable | PoolClient = pool,
  ): Promise<UsagePreferences> {
    const clean = validateUsagePreferences(input.preferences);
    await db.query(
      `INSERT INTO plugin_usage_preferences (plugin_name, account_principal_id, preferences)
       VALUES ($1, $2::uuid, $3::jsonb)
       ON CONFLICT (plugin_name, account_principal_id) DO UPDATE
         SET preferences = EXCLUDED.preferences,
             version = plugin_usage_preferences.version + 1,
             updated_at = now()`,
      [input.pluginName, input.accountId, JSON.stringify(clean)],
    );
    await auditService.record({
      action: 'plugin.usage_preferences.set',
      actor: input.actor,
      resourceType: 'plugin',
      resourceId: input.pluginName,
      metadata: {
        account: input.accountId,
        sidebarMode: clean.sidebarSelection.mode,
        selectedCount: clean.sidebarSelection.selectedKeys.length,
        mergedPoolCount: clean.dedup.mergedPools.length,
      },
    }, db as PoolClient).catch(() => undefined);
    return clean;
  }
}

export const usagePreferencesService = new PluginUsagePreferencesService();

export async function getUsagePreferences(
  pluginName: string,
  accountId: string | null,
  db: Queryable = pool,
): Promise<UsagePreferences> {
  return usagePreferencesService.get(pluginName, accountId, db);
}

export async function saveUsagePreferences(
  input: {
    pluginName: string;
    accountId: string;
    preferences: UsagePreferences;
    actor: AuditActor;
  },
  db: Queryable | PoolClient = pool,
): Promise<UsagePreferences> {
  return usagePreferencesService.save(input, db);
}
