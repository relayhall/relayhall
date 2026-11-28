/**
 * PluginAccessEntries.ts — the read of `plugin_access_entries` (the universal
 * change request, design ratified by owner ruling E325, section 3 row
 * `plugin.capability`; plugin defaults owner ruling E313; train T3 slice S8).
 *
 * A non-view capability for one Account is the deployment file's per-Account
 * list UNION this table. The predicate itself stays in PluginHostContract
 * (`pluginAccountCan`, `pluginAccountHasExplicitGrant`), which takes what this
 * module reads: a site that passes nothing gets the file alone, so a forgotten
 * read fails closed. There is no cache and no restart: each proxy request reads
 * the row (section 7.2: "Plugin rows take effect at the next proxy request").
 *
 * An expired row grants nothing from its expiry on, whether or not the revert
 * sweep has removed it yet. `view` is never read from here: it is the E313
 * default, and the table's CHECK refuses it.
 */
import { pool } from '../db/connection';
import type { LoadedPlugin, PluginConfig, PluginLoader } from './PluginLoader';
import { PLUGIN_DEFAULT_CAPABILITY, pluginAccountHasExplicitGrant } from './PluginHostContract';

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const NONE: ReadonlySet<string> = new Set<string>();

/** The one liveness predicate every read of the table uses. */
const LIVE_ENTRY = '(expires_at IS NULL OR expires_at > NOW())';

/** The loaded installation a change request reads its manifest from (set with the registry's loader). */
let loader: PluginLoader | null = null;

export function setPluginAccessLoader(next: PluginLoader): void {
  loader = next;
}

export function loadedPlugin(name: string): LoadedPlugin | undefined {
  return loader?.getPlugin(name);
}

/** The live table capabilities of one Account on one plugin. */
export async function pluginAccessEntryCapabilities(pluginName: string, accountId: string, q: Queryable = pool): Promise<ReadonlySet<string>> {
  const rows = await q.query(
    `SELECT capability FROM plugin_access_entries WHERE plugin_name = $1 AND account_id = $2 AND ${LIVE_ENTRY}`, [pluginName, accountId]);
  return new Set(rows.rows.map((row) => String(row.capability)));
}

/**
 * What one check of one capability needs: nothing for `view` or no Account, and
 * nothing when the file already answers yes, so the table is read only when it
 * can change the answer.
 */
export async function pluginAccessEntriesFor(config: PluginConfig, accountId: string | null, capability: string, q: Queryable = pool): Promise<ReadonlySet<string>> {
  if (!accountId || capability === PLUGIN_DEFAULT_CAPABILITY || pluginAccountHasExplicitGrant(config, accountId, capability)) return NONE;
  return pluginAccessEntryCapabilities(config.name, accountId, q);
}

/** Every live capability of one Account, per plugin: the registry reads one statement for its whole list. */
export async function pluginAccessEntriesOfAccount(accountId: string | null, q: Queryable = pool): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const out = new Map<string, Set<string>>();
  if (!accountId) return out;
  const rows = await q.query(`SELECT plugin_name, capability FROM plugin_access_entries WHERE account_id = $1 AND ${LIVE_ENTRY}`, [accountId]);
  for (const row of rows.rows) {
    const name = String(row.plugin_name);
    out.set(name, (out.get(name) ?? new Set<string>()).add(String(row.capability)));
  }
  return out;
}
