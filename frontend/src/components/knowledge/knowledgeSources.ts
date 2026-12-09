/**
 * THE SOURCES TAB'S READ MODEL (card 1fd5de08, F14 line 3, slice F14-3a; design
 * ratified as E497).
 *
 * Three reads, all from the core, none from the knowledge service itself:
 *
 *   GET /knowledge-source-administration   administrators and root only: every
 *                                          capable source with its owner-plane
 *                                          settings (credential reference NAMES,
 *                                          never a secret) and registration
 *                                          state. A 401 or 403 means "not an
 *                                          administrator"; the tab then lists
 *                                          the viewer's own sources instead.
 *   GET /knowledge-sources                 the viewer's queryable set (unchanged)
 *   GET /knowledge-source-status/:id       reachability from the core's own audit
 *                                          of searches and reads: aggregates
 *                                          only, estate-wide for administrators,
 *                                          the viewer's own searches otherwise
 *
 * The page never reads owner-plane fields from `GET /services`, and it adds no
 * write: registration stays in Settings > Services (choice C7) and nothing here
 * edits an owner-plane setting (choice C3).
 */
import { authenticatedFetch } from '../../utils/auth';
import type { PluginInfo } from '../../types/plugin';
import { parseDefaultConnector, type DefaultConnectorView } from '../../utils/knowledgeSourceRegistrationApi';
import { parseDescriptorDigestion, type DescriptorDigestionSummary } from './knowledgeDigestion';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export type RegistrationOrigin = 'services' | 'by-hand' | 'built-in';

export interface OwnerPlaneSettings {
  queryEndpoint: string | null;
  getEndpoint: string | null;
  writeEndpoint: string | null;
  credentialReference: string | null;
  credentialResolves: boolean;
  claimsMode: string;
  subjectMode: string;
  relevantGroups: string[];
  allowedNetworks: string[];
}

export interface LifecyclePinView {
  configured: boolean;
  pinMode: 'state-digest' | 'revision' | null;
  currentServiceState: string | null;
  acceptedServiceStates: string[];
  acceptedStateCount: number;
  lastGoodRenewalAt: string | null;
  lastRefusalReason: string | null;
  lastRefusalAt: string | null;
  staleSinceAt: string | null;
}

export interface RegistrationDetails {
  fingerprint: { display: string; confirmation: 'checked' | 'typed'; confirmedAt: string };
  channel: { resolves: boolean };
  operatorSteps: Array<{ id: string; done: boolean; text: string }>;
  lifecycleExport: {
    configured: boolean;
    keyRecorded: boolean;
    pinMode?: 'state-digest' | 'revision' | null;
    currentServiceState?: string | null;
    acceptedServiceStates?: string[];
    acceptedStateCount?: number;
    lastGoodRenewalAt?: string | null;
    lastRefusalReason?: string | null;
    lastRefusalAt?: string | null;
    staleSinceAt?: string | null;
  };
  /** D1-d (E500): how the board trusts the endpoint; `pinned` = exactly one certificate at each connection. */
  trust?: { mode: 'default' | 'pinned'; certificate: { display: string } | null };
}

/**
 * Why the viewer may use a source (owner ruling E622): the reasons the core
 * gives on `GET /knowledge-sources`, computed over the viewer's own set only.
 */
export type UsableReason =
  | { basis: 'root' | 'administrator' | 'grant' | 'selector' }
  | { basis: 'project'; projectId: string; projectName: string }
  | { basis: 'compartment'; projectId: string; projectName: string; operation: 'read' | 'write'; expiresAt: string | null; via: 'account' | 'group' };

/** One source on the tab. `admin` is present only for an administrator's list, `usableBecause` only for the viewer's. */
export interface SourceRow {
  id: string;
  name: string;
  slug: string;
  description: string;
  inProcess: boolean;
  protocolVersion: number;
  compartmentMode: string | null;
  categories: string[];
  compartments: string[];
  digestion?: DescriptorDigestionSummary;
  usableBecause?: UsableReason[];
  admin?: {
    origin: RegistrationOrigin;
    /** The built-in default knowledge connector (slug `relaybrain`, E543). */
    builtInDefault: boolean;
    ownerPlane: OwnerPlaneSettings | null;
    registration: RegistrationDetails | null;
    confirmedByLabel: string | null;
  };
}

export interface SourcesView {
  /** `administrator`: the owner-plane list. `viewer`: the sources this person may query. */
  mode: 'administrator' | 'viewer';
  sources: SourceRow[];
  /** The built-in default knowledge connector's description (administrators only; E543). */
  defaultConnector?: DefaultConnectorView | null;
}

export interface ClassFigures { searches: number; gets: number; lastAt: string | null }

export interface SourceStatus {
  /** `estate`: every caller's rows. `own`: this person's own searches and those of their own Connectors and Agents (E574). */
  audience: 'estate' | 'own';
  windowDays: number;
  reached: ClassFigures;
  sourceFailure: ClassFigures;
  refusedForCaller: ClassFigures;
  recordedBy: string;
  lifecyclePin?: LifecyclePinView;
}

export type StatusResult = { ok: true; status: SourceStatus } | { ok: false; reason: 'unavailable' | 'failed' };

export class SourcesLoadError extends Error {}

async function readJson(response: Response): Promise<any> {
  try { return await response.json(); } catch { return null; }
}

function str(value: unknown): string { return typeof value === 'string' ? value : ''; }
function strings(value: unknown): string[] { return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []; }

function adminRow(raw: any): SourceRow {
  const owner = raw?.ownerPlane;
  const reg = raw?.registration;
  const digestion = parseDescriptorDigestion(raw?.documents);
  return {
    id: str(raw?.id), name: str(raw?.name), slug: str(raw?.slug), description: str(raw?.description),
    inProcess: raw?.inProcess === true,
    protocolVersion: typeof raw?.protocolVersion === 'number' ? raw.protocolVersion : 1,
    compartmentMode: typeof raw?.compartmentMode === 'string' ? raw.compartmentMode : null,
    categories: strings(raw?.categories),
    compartments: strings(raw?.compartments),
    ...(digestion ? { digestion } : {}),
    admin: {
      origin: raw?.registrationOrigin === 'services' || raw?.registrationOrigin === 'built-in' ? raw.registrationOrigin : 'by-hand',
      builtInDefault: raw?.builtInDefault === true,
      ownerPlane: owner ? {
        queryEndpoint: owner.queryEndpoint ?? null, getEndpoint: owner.getEndpoint ?? null, writeEndpoint: owner.writeEndpoint ?? null,
        credentialReference: owner.credentialReference ?? null, credentialResolves: owner.credentialResolves === true,
        claimsMode: str(owner.claimsMode), subjectMode: str(owner.subjectMode),
        relevantGroups: strings(owner.relevantGroups), allowedNetworks: strings(owner.allowedNetworks),
      } : null,
      confirmedByLabel: typeof raw?.confirmedByLabel === 'string' && raw.confirmedByLabel ? raw.confirmedByLabel : null,
      registration: reg ? {
        fingerprint: {
          display: str(reg.fingerprint?.display), confirmation: reg.fingerprint?.confirmation === 'typed' ? 'typed' : 'checked',
          confirmedAt: str(reg.fingerprint?.confirmedAt),
        },
        channel: { resolves: reg.channel?.resolves === true },
        operatorSteps: Array.isArray(reg.operatorSteps)
          ? reg.operatorSteps.map((s: any) => ({ id: str(s?.id), done: s?.done === true, text: str(s?.text) })) : [],
        lifecycleExport: {
          configured: reg.lifecycleExport?.configured === true,
          keyRecorded: reg.lifecycleExport?.keyRecorded === true,
          ...(reg.lifecycleExport?.pinMode !== undefined
            ? {
                pinMode: reg.lifecycleExport.pinMode === 'state-digest' || reg.lifecycleExport.pinMode === 'revision'
                  ? reg.lifecycleExport.pinMode
                  : null,
                currentServiceState: typeof reg.lifecycleExport.currentServiceState === 'string' ? reg.lifecycleExport.currentServiceState : null,
                acceptedServiceStates: strings(reg.lifecycleExport.acceptedServiceStates),
                acceptedStateCount: typeof reg.lifecycleExport.acceptedStateCount === 'number' ? reg.lifecycleExport.acceptedStateCount : 0,
                lastGoodRenewalAt: typeof reg.lifecycleExport.lastGoodRenewalAt === 'string' ? reg.lifecycleExport.lastGoodRenewalAt : null,
                lastRefusalReason: typeof reg.lifecycleExport.lastRefusalReason === 'string' ? reg.lifecycleExport.lastRefusalReason : null,
                lastRefusalAt: typeof reg.lifecycleExport.lastRefusalAt === 'string' ? reg.lifecycleExport.lastRefusalAt : null,
                staleSinceAt: typeof reg.lifecycleExport.staleSinceAt === 'string' ? reg.lifecycleExport.staleSinceAt : null,
              }
            : {}),
        },
        trust: reg.trust?.mode === 'pinned'
          ? { mode: 'pinned', certificate: reg.trust.certificate ? { display: str(reg.trust.certificate.display) } : null }
          : { mode: 'default', certificate: null },
      } : null,
    },
  };
}

const SIMPLE_BASES = new Set(['root', 'administrator', 'grant', 'selector']);

function usableReasons(raw: unknown): UsableReason[] {
  if (!Array.isArray(raw)) return [];
  const reasons: UsableReason[] = [];
  for (const entry of raw as any[]) {
    if (SIMPLE_BASES.has(entry?.basis)) reasons.push({ basis: entry.basis });
    else if (entry?.basis === 'project' && typeof entry.projectId === 'string') {
      reasons.push({
        basis: 'project',
        projectId: entry.projectId,
        projectName: str(entry.projectName),
      });
    } else if (entry?.basis === 'compartment' && typeof entry.projectId === 'string') {
      reasons.push({
        basis: 'compartment', projectId: entry.projectId, projectName: str(entry.projectName),
        operation: entry.operation === 'write' ? 'write' : 'read',
        expiresAt: typeof entry.expiresAt === 'string' ? entry.expiresAt : null,
        via: entry.via === 'group' ? 'group' : 'account',
      });
    }
  }
  return reasons;
}

/** A reason in words; the MCP tool and the CLI say the same. */
export function usableReasonText(reason: UsableReason, formatInstant: (value: string) => string = (value) => value): string {
  switch (reason.basis) {
    case 'root': return 'Root: every source';
    case 'administrator': return 'Your Account is an administrator';
    case 'grant': return 'An access grant on this source';
    case 'selector': return 'An access profile whose selector covers this source';
    case 'project': return `Read access on Project ${reason.projectName}`;
    case 'compartment':
      return `Compartment ${reason.operation} on Project ${reason.projectName}${reason.via === 'group' ? ', through a Group' : ''}; `
        + (reason.expiresAt ? `until ${formatInstant(reason.expiresAt)}` : 'no expiry');
    default: return '';
  }
}

function viewerRow(raw: any): SourceRow {
  const digestion = parseDescriptorDigestion(raw?.documents);
  return {
    id: str(raw?.id), name: str(raw?.name), slug: str(raw?.slug), description: str(raw?.description),
    inProcess: raw?.inProcess === true,
    protocolVersion: typeof raw?.protocol_version === 'number' ? raw.protocol_version : 1,
    compartmentMode: typeof raw?.compartment_mode === 'string' ? raw.compartment_mode : null,
    categories: strings(raw?.categories),
    compartments: strings(raw?.compartments),
    ...(digestion ? { digestion } : {}),
    usableBecause: usableReasons(raw?.usableBecause),
  };
}

/**
 * The tab's list. The administrator endpoint is asked first; a refusal means
 * only that this person is not an administrator, so the list they may query
 * is shown instead. Any other failure is an error to show, never an empty list.
 */
export async function loadSourcesView(): Promise<SourcesView> {
  let administration: Response;
  try { administration = await authenticatedFetch(`${API}/knowledge-source-administration`); } catch { throw new SourcesLoadError('unreachable'); }
  if (administration.ok) {
    const body = await readJson(administration);
    return {
      mode: 'administrator', sources: Array.isArray(body?.sources) ? body.sources.map(adminRow) : [],
      defaultConnector: parseDefaultConnector(body?.defaultConnector),
    };
  }
  if (administration.status !== 401 && administration.status !== 403) throw new SourcesLoadError('failed');
  let listed: Response;
  try { listed = await authenticatedFetch(`${API}/knowledge-sources`); } catch { throw new SourcesLoadError('unreachable'); }
  if (!listed.ok) throw new SourcesLoadError('failed');
  const body = await readJson(listed);
  return { mode: 'viewer', sources: Array.isArray(body?.sources) ? body.sources.map(viewerRow) : [] };
}

function figures(raw: any): ClassFigures {
  return {
    searches: typeof raw?.searches === 'number' ? raw.searches : 0,
    gets: typeof raw?.gets === 'number' ? raw.gets : 0,
    lastAt: typeof raw?.lastAt === 'string' ? raw.lastAt : null,
  };
}

/** One source's reachability. A 404 or 403 is "not available to you"; anything else is a failed read. */
export async function loadSourceStatus(id: string): Promise<StatusResult> {
  let response: Response;
  try { response = await authenticatedFetch(`${API}/knowledge-source-status/${encodeURIComponent(id)}`); } catch { return { ok: false, reason: 'failed' }; }
  if (response.status === 403 || response.status === 404) return { ok: false, reason: 'unavailable' };
  if (!response.ok) return { ok: false, reason: 'failed' };
  const body = await readJson(response);
  if (!body || typeof body !== 'object') return { ok: false, reason: 'failed' };
  return {
    ok: true,
    status: {
      audience: body.audience === 'estate' ? 'estate' : 'own',
      windowDays: typeof body.windowDays === 'number' ? body.windowDays : 7,
      reached: figures(body.reached), sourceFailure: figures(body.sourceFailure), refusedForCaller: figures(body.refusedForCaller),
      recordedBy: str(body.recordedBy) || 'As recorded by the core; a search whose audit write failed is not counted.',
      ...(body.lifecyclePin && typeof body.lifecyclePin === 'object'
        ? {
            lifecyclePin: {
              configured: body.lifecyclePin.configured === true,
              pinMode: body.lifecyclePin.pinMode === 'state-digest' || body.lifecyclePin.pinMode === 'revision'
                ? body.lifecyclePin.pinMode
                : null,
              currentServiceState: typeof body.lifecyclePin.currentServiceState === 'string' ? body.lifecyclePin.currentServiceState : null,
              acceptedServiceStates: strings(body.lifecyclePin.acceptedServiceStates),
              acceptedStateCount: typeof body.lifecyclePin.acceptedStateCount === 'number' ? body.lifecyclePin.acceptedStateCount : 0,
              lastGoodRenewalAt: typeof body.lifecyclePin.lastGoodRenewalAt === 'string' ? body.lifecyclePin.lastGoodRenewalAt : null,
              lastRefusalReason: typeof body.lifecyclePin.lastRefusalReason === 'string' ? body.lifecyclePin.lastRefusalReason : null,
              lastRefusalAt: typeof body.lifecyclePin.lastRefusalAt === 'string' ? body.lifecyclePin.lastRefusalAt : null,
              staleSinceAt: typeof body.lifecyclePin.staleSinceAt === 'string' ? body.lifecyclePin.staleSinceAt : null,
            },
          }
        : {}),
    },
  };
}

export const ORIGIN_TEXT: Record<RegistrationOrigin, string> = {
  services: 'Registered through Services',
  'by-hand': 'Registered by hand',
  'built-in': 'Built in',
};

/** The total of one class, searches and reads together. */
export function classTotal(figure: ClassFigures): number { return figure.searches + figure.gets; }

/** A count of searches and reads in words, e.g. "3 searches and 1 read". */
export function countsText(figure: ClassFigures): string {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return `${plural(figure.searches, 'search', 'searches')} and ${plural(figure.gets, 'read', 'reads')}`;
}

/** Whether the window holds any recorded search or read of the source at all. */
export function hasRecordedActivity(status: SourceStatus): boolean {
  return classTotal(status.reached) + classTotal(status.sourceFailure) + classTotal(status.refusedForCaller) > 0;
}

/**
 * The settings link of a source's plugin, when one is installed. A plugin
 * belongs to a source when it is an installed, healthy `rh.plugin/1` plugin whose
 * name, without the `claw-` prefix, is the source's slug and which registers a
 * deployment-scoped settings page. Nothing of the plugin's settings is shown or
 * duplicated here (choice C1): the tab only links to the page the plugin
 * registers. No plugin installed means no link.
 */
export function pluginSettingsLink(source: Pick<SourceRow, 'slug'>, plugins: readonly PluginInfo[]): { href: string; label: string } | null {
  if (!source.slug) return null;
  for (const plugin of plugins) {
    if (plugin.schema_version !== 'rh.plugin/1' || !plugin.healthy) continue;
    if (plugin.name.replace(/^claw-/, '') !== source.slug) continue;
    const setting = (plugin.settings ?? []).find((entry) => entry.scope === 'deployment');
    if (!setting) continue;
    return {
      href: `/settings/plugins?plugin=${encodeURIComponent(plugin.name)}&setting=${encodeURIComponent(setting.id)}`,
      label: setting.label,
    };
  }
  return null;
}
