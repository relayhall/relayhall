/**
 * PluginChangeTargets.ts — the plugin target of the universal change request
 * (design ratified by owner ruling E325, sections 3, 4.1, 4.2, 5.4, 6, 7.2 and
 * 7.4; plugin defaults owner ruling E313; train T3 slice S8). ChangeRequestService
 * calls this at filing, at the stale re-check and at apply; ChangeRevertService
 * at the revert. This module owns the shape and nothing else.
 *
 *   plugin.capability  targetId `<plugin>` or `<plugin>:<account>`, stored as the
 *                      pair; {capability, expiresAt?}, for one Account named as
 *                      the grantee (omitted, the filer's own). `view` is the E313
 *                      default and not requestable; the capability is one the
 *                      loaded manifest's allow rules name. Filed by root or an
 *                      administrator for any Account and by anyone else for
 *                      itself; decided by root or an administrator login session,
 *                      the loaded manifest its only ceiling (section 5.1 (5)).
 *
 * A PLUGIN THE FILER CANNOT READ answers exactly as an absent one (section 4.2):
 * reading it is `services:read` on the presenting authority and, below an
 * administrator, the view the file gives the filer's Account on a plugin not
 * disabled. A legacy (non-v1) entry has no capability vocabulary and is absent.
 *
 * LIFETIME (section 7.4, "standing with expiry"): a row carries an expiry (default
 * 14 days, at most 90), narrowed to a shorter one at decide and removed by the
 * revert sweep while it is still the row this decision wrote. The 5.4 narrowing
 * is the date alone: one row, approve or deny.
 *
 * APPLY (section 7.2 (b)): the row is committed in the decide transaction and
 * takes effect at the next proxy request. There is no exporter here.
 */
import type { PoolClient } from 'pg';

import { ApprovalError, type ApprovalRefusal } from './ApprovalService';
import { auditService, type AuditActor } from './AuditService';
import { loadedPlugin, pluginAccessEntryCapabilities } from './PluginAccessEntries';
import { isPluginV1, PLUGIN_DEFAULT_CAPABILITY, pluginAccountCan, pluginAccountHasExplicitGrant } from './PluginHostContract';
import type { LoadedPlugin } from './PluginLoader';
import { PLUGIN_AVAILABILITY_STATES, pluginSettingsSchemaOf, pluginSettingsService, type PluginAvailabilityState } from './PluginSettingsService';
import { PluginSettingsError, validateLockedKeys, validateSettingsValues } from './PluginSettingsSchema';
import { pluginHostLoader } from '../routes/pluginHost';
import { scopesSatisfy } from '../utils/scopeMap';
import { isAcceptedOperation } from '../utils/changeTargetOperations';

/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const PLUGIN_CAPABILITY_OPERATIONS = ['policy', 'settings', 'cleanup'] as const;

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
type Subject = ApprovalRefusal['subject'];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_AVAILABILITIES: readonly PluginAvailabilityState[] = PLUGIN_AVAILABILITY_STATES;
const SECRET_KEY_PATTERN = /^(api_?key|secret|password|token|private_?key|client_?secret|access_?token|refresh_?token|signing_?secret)$/i;

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

export function isPluginAdminChange(change: unknown): boolean {
  if (!change || typeof change !== 'object' || Array.isArray(change)) return false;
  const obj = change as Record<string, unknown>;
  return (
    'operation' in obj ||
    'availability' in obj ||
    'values' in obj ||
    'lockedKeys' in obj ||
    'clearChoices' in obj ||
    'policy' in obj ||
    'settings' in obj
  );
}

export interface PluginFilingContext {
  /** The filer's chain-root Account. */
  accountId: string;
  /** The filing tier (section 4.1): root and an administrator read every installed plugin. */
  tier: string;
  grantee: { type: 'principal' | 'group'; id: string } | null;
  /** The presenting authority's scopes. */
  filerScopes: string[] | null | undefined;
  requestedExpiry: (raw: unknown) => string;
}

export interface PluginFiling {
  targetId: string;
  before: Record<string, unknown>;
  requested: Record<string, unknown>;
  objects: Array<{ objectId: string; ownerIds: string[] }>;
  scope: { projectIds: string[]; reportIds: string[]; groupIds: string[] };
  subject: string;
}

function refuse(status: number, code: string, message: string, subject: Subject, section: string, rule: string,
  detail: Record<string, unknown> = {}): ApprovalError {
  return new ApprovalError(status, code, message, { rule, subject, clause: `change requests section ${section}`, kind: 'change', ...detail });
}

const notFound = (): ApprovalError => refuse(404, 'TARGET_NOT_FOUND', 'the plugin resolves to nothing within your standing', 'target', '4.2',
  'the target exists and the filer reads it');

const v1Plugin = (name: string): LoadedPlugin | null => {
  const plugin = loadedPlugin(name) ?? pluginHostLoader()?.getPlugin(name);
  return plugin?.manifest && isPluginV1(plugin.manifest) ? plugin : null;
};

/** The non-view capabilities the loaded manifest's allow rules name: the vocabulary is open per manifest, this is its only ceiling (section 3). */
export function requestablePluginCapabilities(plugin: LoadedPlugin): string[] {
  const named = (plugin.manifest?.api?.allow ?? []).map((rule) => rule.capability);
  return [...new Set(named.filter((capability): capability is string => typeof capability === 'string' && capability !== PLUGIN_DEFAULT_CAPABILITY))].sort();
}

/** Who reads a plugin at filing (section 4.2): the presenting authority's scope, then the file's view below an administrator. */
async function filerReads(plugin: LoadedPlugin, ctx: PluginFilingContext): Promise<boolean> {
  if (!scopesSatisfy(ctx.filerScopes, 'services:read' as never)) return false;
  if (ctx.tier === 'root' || ctx.tier === 'administrator') return true;
  if (!pluginAccountCan(plugin.config, ctx.accountId)) return false;
  return (await pluginSettingsService.availability(plugin.name, ctx.accountId)).state !== 'disabled';
}

/** The Account holds this capability now: the file's list or a live row. */
async function held(q: Queryable, plugin: LoadedPlugin, accountId: string, capability: string): Promise<boolean> {
  return pluginAccountHasExplicitGrant(plugin.config, accountId, capability, await pluginAccessEntryCapabilities(plugin.name, accountId, q));
}

function hasSecretKeyRecursive(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(k) && v !== null && v !== undefined && v !== '') {
      return k;
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const nested = hasSecretKeyRecursive(v);
      if (nested) return `${k}.${nested}`;
    }
  }
  return null;
}

async function resolvePluginAdminFiling(
  rawTargetId: unknown,
  change: Record<string, unknown>,
  ctx: PluginFilingContext,
): Promise<PluginFiling> {
  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user has no standing to ask for a plugin administration change: root or an administrator files it',
      'requester',
      '4.1',
      'plugin policy, settings, and cleanup are filed by root or an administrator',
      { tier: ctx.tier },
    );
  }
  if (!scopesSatisfy(ctx.filerScopes, 'services:read' as never) && !scopesSatisfy(ctx.filerScopes, 'services:write' as never)) {
    throw notFound();
  }

  const rawPluginName =
    typeof rawTargetId === 'string' && rawTargetId.trim()
      ? rawTargetId.trim()
      : typeof change.pluginId === 'string' && change.pluginId.trim()
        ? change.pluginId.trim()
        : typeof change.plugin === 'string' && change.plugin.trim()
          ? change.plugin.trim()
          : '';
  const pluginName = rawPluginName.split(':')[0];
  const plugin = pluginName ? v1Plugin(pluginName) : null;
  if (!plugin) throw notFound();

  const rawOp = change.operation;
  const inferredOp =
    rawOp !== undefined
      ? rawOp
      : 'availability' in change || 'clearChoices' in change || 'policy' in change
        ? 'policy'
        : 'values' in change || 'lockedKeys' in change || 'settings' in change
          ? 'settings'
          : undefined;

  if (!isAcceptedOperation(PLUGIN_CAPABILITY_OPERATIONS, inferredOp)) {
    throw refuse(
      422,
      'INVALID_OPERATION',
      "plugin.capability administration operation must be 'policy', 'settings', or 'cleanup'",
      'requester',
      '3.1',
      "operation is 'policy', 'settings', or 'cleanup'",
    );
  }

  if (inferredOp === 'policy') {
    const allowed = ['operation', 'pluginId', 'plugin', 'availability', 'clearChoices', 'policy'];
    const extra = Object.keys(change).filter((k) => !allowed.includes(k)).sort();
    if (extra.length > 0) {
      throw refuse(
        422,
        'UNKNOWN_FIELD',
        `unknown field on plugin.capability policy change: ${extra.join(', ')}`,
        'requester',
        '3.1',
        `plugin.capability policy admits ${allowed.join(', ')}`,
        { fields: extra },
      );
    }
    const policyNested =
      change.policy && typeof change.policy === 'object' && !Array.isArray(change.policy)
        ? (change.policy as Record<string, unknown>)
        : null;
    const availability = change.availability ?? policyNested?.availability;
    const clearChoices = change.clearChoices ?? policyNested?.clearChoices;
    if (typeof availability !== 'string' || !(VALID_AVAILABILITIES as readonly string[]).includes(availability)) {
      throw refuse(
        422,
        'INVALID_AVAILABILITY',
        `availability must be one of ${VALID_AVAILABILITIES.join(', ')}`,
        'requester',
        '3.1',
        'availability is enabled, opt_in, opt_out, or disabled',
      );
    }
    if (clearChoices !== undefined && typeof clearChoices !== 'boolean') {
      throw refuse(
        422,
        'INVALID_CLEAR_CHOICES',
        'clearChoices must be a boolean when provided',
        'requester',
        '3.1',
        'clearChoices is a boolean',
      );
    }
    const beforePolicy = await pluginSettingsService.policy(plugin.name);
    if (beforePolicy.state === availability && !clearChoices) {
      throw refuse(
        409,
        'ALREADY_HELD',
        `plugin ${plugin.name} already has availability '${availability}'`,
        'target',
        '4.2',
        'a policy change changes availability or clears choices',
      );
    }
    return {
      targetId: plugin.name,
      before: {
        plugin: plugin.name,
        operation: 'policy',
        availability: beforePolicy.state,
        revision: beforePolicy.revision,
      },
      requested: {
        operation: 'policy',
        plugin: plugin.name,
        availability,
        ...(clearChoices !== undefined ? { clearChoices: Boolean(clearChoices) } : {}),
      },
      objects: [{ objectId: `plugin:${plugin.name}:policy`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      subject: `plugin.capability policy (${availability}) on ${plugin.name}`,
    };
  }

  if (inferredOp === 'settings') {
    const allowed = ['operation', 'pluginId', 'plugin', 'values', 'lockedKeys', 'settings'];
    const extra = Object.keys(change).filter((k) => !allowed.includes(k)).sort();
    if (extra.length > 0) {
      throw refuse(
        422,
        'UNKNOWN_FIELD',
        `unknown field on plugin.capability settings change: ${extra.join(', ')}`,
        'requester',
        '3.1',
        `plugin.capability settings admits ${allowed.join(', ')}`,
        { fields: extra },
      );
    }
    const settingsNested =
      change.settings && typeof change.settings === 'object' && !Array.isArray(change.settings)
        ? (change.settings as Record<string, unknown>)
        : null;
    const rawValues = change.values ?? settingsNested?.values ?? {};
    const rawLockedKeys = change.lockedKeys ?? settingsNested?.lockedKeys;

    const secretField = hasSecretKeyRecursive(rawValues);
    if (secretField) {
      throw refuse(
        422,
        'SECRET_VALUE_REFUSED',
        `plugin.capability never carries a raw secret value in settings (${secretField})`,
        'requester',
        '3.1',
        'No target carries a secret value',
        { field: secretField },
      );
    }

    const schema = pluginSettingsSchemaOf(plugin);
    let cleanedValues: Record<string, unknown>;
    let cleanedLocked: string[];
    try {
      cleanedValues = validateSettingsValues(schema, rawValues, 'deployment');
      cleanedLocked = validateLockedKeys(schema, rawLockedKeys);
    } catch (e) {
      if (e instanceof PluginSettingsError) {
        throw refuse(
          422,
          e.code,
          e.message,
          'requester',
          '3.1',
          'settings values match the plugin manifest schema',
          e.field ? { field: e.field } : {},
        );
      }
      throw e;
    }
    const currentLayers = await pluginSettingsService.layers(plugin.name, null);
    const currentValues = currentLayers.deployment?.values ?? {};
    const currentLocked = currentLayers.deployment?.locked ?? [];
    const currentRevision = currentLayers.deployment?.revision ?? 0;
    return {
      targetId: plugin.name,
      before: {
        plugin: plugin.name,
        operation: 'settings',
        values: currentValues,
        lockedKeys: currentLocked,
        revision: currentRevision,
      },
      requested: {
        operation: 'settings',
        plugin: plugin.name,
        values: cleanedValues,
        lockedKeys: rawLockedKeys === undefined ? currentLocked : cleanedLocked,
      },
      objects: [{ objectId: `plugin:${plugin.name}:settings`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      subject: `plugin.capability settings on ${plugin.name}`,
    };
  }

  // inferredOp === 'cleanup'
  const allowed = ['operation', 'pluginId', 'plugin'];
  const extra = Object.keys(change).filter((k) => !allowed.includes(k)).sort();
  if (extra.length > 0) {
    throw refuse(
      422,
      'UNKNOWN_FIELD',
      `unknown field on plugin.capability cleanup change: ${extra.join(', ')}`,
      'requester',
      '3.1',
      `plugin.capability cleanup admits ${allowed.join(', ')}`,
      { fields: extra },
    );
  }
  const currentLayers = await pluginSettingsService.layers(plugin.name, null);
  return {
    targetId: plugin.name,
    before: {
      plugin: plugin.name,
      operation: 'cleanup',
      values: currentLayers.deployment?.values ?? {},
      lockedKeys: currentLayers.deployment?.locked ?? [],
      revision: currentLayers.deployment?.revision ?? 0,
    },
    requested: {
      operation: 'cleanup',
      plugin: plugin.name,
    },
    objects: [{ objectId: `plugin:${plugin.name}:cleanup`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    subject: `plugin.capability cleanup on ${plugin.name}`,
  };
}

/** The reading of one plugin.capability filing (section 3). */
export async function resolvePluginFiling(q: Queryable, rawTargetId: unknown, change: Record<string, unknown>, ctx: PluginFilingContext): Promise<PluginFiling> {
  if (isPluginAdminChange(change)) {
    return resolvePluginAdminFiling(rawTargetId, change, ctx);
  }
  const parts = typeof rawTargetId === 'string' ? rawTargetId.split(':') : [];
  if (parts.length < 1 || parts.length > 2 || !parts[0] || (parts.length === 2 && !UUID_PATTERN.test(parts[1]))) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', "targetId is '<plugin>' or '<plugin>:<account>'", 'requester', '2.1', 'the plugin target is <plugin>:<account>');
  }
  const plugin = v1Plugin(parts[0]);
  if (!plugin || !(await filerReads(plugin, ctx))) throw notFound();
  const grantee = ctx.grantee;
  if (!grantee) {
    throw refuse(422, 'GRANTEE_NOT_ADMISSIBLE', 'a plugin.capability grant names an Account grantee', 'grantee', '2.1', 'the plugin target names its grantee');
  }
  if (parts.length === 2 && parts[1].toLowerCase() !== grantee.id.toLowerCase()) {
    throw refuse(422, 'GRANTEE_NOT_ADMISSIBLE', "the Account in targetId is the grantee: name it with granteePrincipalId too", 'grantee', '2.1',
      'the plugin target names its grantee');
  }
  const unknown = Object.keys(change).filter((key) => !['capability', 'expiresAt'].includes(key)).sort();
  if (unknown.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a plugin.capability change carries capability and expiresAt only (got ${unknown.join(', ')})`,
      'requester', '3', 'the plugin.capability spec is {capability, expiresAt?}', { fields: unknown });
  }
  const capabilities = requestablePluginCapabilities(plugin);
  const capability = change.capability;
  if (typeof capability !== 'string' || capability.length === 0) {
    throw refuse(422, 'CAPABILITY_REQUIRED', 'a plugin.capability change names its capability', 'requester', '3',
      'the plugin.capability spec names one capability', { capabilities, tier: ctx.tier });
  }
  if (capability === PLUGIN_DEFAULT_CAPABILITY) {
    throw refuse(422, 'TARGET_NOT_REQUESTABLE', 'view is the plugin default and is not requested', 'requester', '3',
      'view is the default (E313) and not requestable', { capabilities });
  }
  if (!capabilities.includes(capability)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', "that capability is not one this plugin's manifest names", 'requester', '3',
      "the capability is validated against the loaded manifest's allow rules", { capabilities });
  }
  if (await held(q, plugin, grantee.id, capability)) {
    throw refuse(409, 'ALREADY_HELD', 'the Account already holds this capability', 'grantee', '4.2', 'a capability already held is refused');
  }
  return {
    targetId: `${plugin.name}:${grantee.id}`,
    before: { plugin: plugin.name, capability, held: false },
    requested: { plugin: plugin.name, capability, accountId: grantee.id, expiresAt: ctx.requestedExpiry(change.expiresAt) },
    objects: [{ objectId: `plugin:${plugin.name}:${capability}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    subject: `plugin.capability: ${capability} on ${plugin.name}`,
  };
}

/** What a change's before-state is compared with at decide (section 6): the plugin, its manifest and the row. */
export async function pluginStaleReason(q: Queryable, spec: Record<string, any>): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const plugin = v1Plugin(String(requested.plugin));
  if (!plugin) return 'the plugin is no longer installed';
  if (isPluginAdminChange(requested)) {
    if (requested.operation === 'policy') {
      const current = await pluginSettingsService.policy(plugin.name, q);
      if (current.state !== before.availability || current.revision !== Number(before.revision ?? 0)) {
        return 'the plugin availability policy changed meanwhile';
      }
      return null;
    }
    const currentLayers = await pluginSettingsService.layers(plugin.name, null, q);
    const currentValues = currentLayers.deployment?.values ?? {};
    const currentLocked = currentLayers.deployment?.locked ?? [];
    const currentRevision = currentLayers.deployment?.revision ?? 0;
    if (
      currentRevision !== Number(before.revision ?? 0) ||
      stableJson(currentValues) !== stableJson(before.values ?? {}) ||
      stableJson(currentLocked) !== stableJson(before.lockedKeys ?? [])
    ) {
      return 'the plugin deployment settings changed meanwhile';
    }
    return null;
  }
  if (!requestablePluginCapabilities(plugin).includes(String(requested.capability))) return 'the plugin no longer names this capability';
  return await held(q, plugin, String(requested.accountId), String(requested.capability)) ? 'the Account now holds this capability' : null;
}

export interface PluginApplyInput {
  approvalId: string;
  approved: Record<string, any>;
  deciderPrincipalId: string;
  ledger: Record<string, unknown>;
  actor: AuditActor;
}

/**
 * The apply, on the decide transaction (section 3: "insert the row in the decide
 * transaction; audit plugin.access.set", or for PL1-PL3 apply the policy,
 * deployment settings, or cleanup). A dead row of the same key is replaced:
 * it grants nothing, and its own request's revert then finds it changed.
 */
export async function applyPluginCapability(client: PoolClient, input: PluginApplyInput): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const { approved, approvalId } = input;
  if (isPluginAdminChange(approved)) {
    const pluginName = String(approved.plugin);
    const plugin = v1Plugin(pluginName);
    if (!plugin) throw notFound();
    const stepUpRaw = input.ledger?.stepUp as { tokenId?: string; method?: string } | undefined;
    const stepUp = {
      tokenId: String(stepUpRaw?.tokenId ?? ''),
      method: String(stepUpRaw?.method ?? 'password'),
    };
    const within = { client, stepUp, ledger: { decisionLedger: input.ledger } };
    if (approved.operation === 'policy') {
      const currentPolicy = await pluginSettingsService.policy(pluginName, client);
      const policy = await pluginSettingsService.putPolicy(
        {
          plugin,
          availability: approved.availability as PluginAvailabilityState,
          clearChoices: approved.clearChoices,
          expected: currentPolicy.revision,
          actor: input.actor,
          principalId: input.deciderPrincipalId,
          stepUpToken: stepUp.tokenId,
        },
        within,
      );
      return {
        after: {
          plugin: pluginName,
          operation: 'policy',
          availability: policy.state,
          revision: policy.revision,
        },
        effect: {
          plugin: pluginName,
          operation: 'policy',
          policy,
        },
        revertAt: null,
      };
    }
    if (approved.operation === 'settings') {
      const currentLayers = await pluginSettingsService.layers(pluginName, null, client);
      const settings = await pluginSettingsService.putDeployment(
        {
          plugin,
          values: (approved.values ?? {}) as Record<string, unknown>,
          lockedKeys: (approved.lockedKeys ?? []) as string[],
          expected: currentLayers.deployment?.revision ?? 0,
          actor: input.actor,
          principalId: input.deciderPrincipalId,
          stepUpToken: stepUp.tokenId,
        },
        within,
      );
      return {
        after: {
          plugin: pluginName,
          operation: 'settings',
          values: (approved.values ?? {}) as Record<string, unknown>,
          lockedKeys: settings.lockedKeys,
          revision: settings.revision,
        },
        effect: {
          plugin: pluginName,
          operation: 'settings',
          settings,
        },
        revertAt: null,
      };
    }
    const cleaned = await pluginSettingsService.cleanup(
      {
        plugin,
        actor: input.actor,
        principalId: input.deciderPrincipalId,
        stepUpToken: stepUp.tokenId,
      },
      within,
    );
    const afterLayers = await pluginSettingsService.layers(pluginName, null, client);
    return {
      after: {
        plugin: pluginName,
        operation: 'cleanup',
        values: afterLayers.deployment?.values ?? {},
        lockedKeys: afterLayers.deployment?.locked ?? [],
        revision: afterLayers.deployment?.revision ?? 0,
      },
      effect: {
        plugin: pluginName,
        operation: 'cleanup',
        ...cleaned,
      },
      revertAt: null,
    };
  }
  const key = [String(approved.plugin), String(approved.accountId), String(approved.capability)];
  const replaced = await client.query(
    `DELETE FROM plugin_access_entries WHERE plugin_name = $1 AND account_id = $2 AND capability = $3
        AND expires_at IS NOT NULL AND expires_at <= NOW() RETURNING id::text AS id`, key);
  const inserted = await client.query(
    `INSERT INTO plugin_access_entries (plugin_name, account_id, capability, approval_id, added_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT ON CONSTRAINT plugin_access_entries_one_row DO NOTHING RETURNING id::text AS id`,
    [...key, approvalId, input.deciderPrincipalId.toLowerCase(), String(approved.expiresAt)]);
  if (inserted.rows.length === 0) {
    throw refuse(409, 'ALREADY_HELD', 'the Account already holds this capability', 'grantee', '4.2', 'a capability already held is refused');
  }
  const entryId = String(inserted.rows[0].id);
  await auditService.record({
    action: 'plugin.access.set', actor: input.actor, resourceType: 'plugin', resourceId: key[0],
    metadata: {
      ...input.ledger, plugin: key[0], accountId: key[1], capability: key[2], expiresAt: String(approved.expiresAt), entryId,
      ...(replaced.rows.length > 0 ? { replacedExpiredEntryId: String(replaced.rows[0].id) } : {}),
    },
  }, client as never);
  return {
    after: { held: true, expiresAt: String(approved.expiresAt) },
    effect: { plugin: key[0], accountId: key[1], capability: key[2], entryId },
    revertAt: String(approved.expiresAt),
  };
}

/** The date or terminal revert (section 7.4; A13 6(j)): the row goes only while it is the very row this decision wrote. */
export async function revertPluginCapability(client: Queryable, approvalId: string, effect: Record<string, any>): Promise<{ effect: Record<string, unknown> }> {
  const removed = await client.query('DELETE FROM plugin_access_entries WHERE approval_id = $1 RETURNING id::text AS id', [approvalId]);
  const named = { plugin: effect.plugin ?? null, accountId: effect.accountId ?? null, capability: effect.capability ?? null };
  return removed.rows.length > 0
    ? { effect: { ...named, removed: true, outcome: 'removed', entryId: String(removed.rows[0].id) } }
    : { effect: { ...named, removed: false, outcome: 'changed-since' } };
}
