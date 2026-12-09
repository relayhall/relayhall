import { FileKey2, GitFork, KeyRound, LucideIcon, Network, Palette, Plug, Server, SlidersHorizontal, Users, UsersRound, Wrench } from 'lucide-react';
import {
  SettingsNavAudience,
  SettingsNavEntry,
  SettingsSurfaceVisibility,
  settingsEntryVisible,
} from './settingsNavigation';
import { mayChangeRoles } from '../utils/administratorSession';

/**
 * THE ADMINISTRATION AREA, as data (card 5f1e5cdb, slice ADM-S1; design
 * "One Administration area" v3, ratified E988 with Q-A option C).
 *
 * One place for administrator pages, with its own section menu, one name per
 * page and one rule for who sees each page. The shell renders from this file,
 * the router mounts from it, and the census reads it.
 *
 * NOTHING HERE DECIDES AUTHORITY. Every gate below reads an answer the board
 * already gave (`GET /principals/me` and one `GET /plugin-admin` probe) or the
 * pinned display mirror of the board's role list (`mayChangeRoles`). The
 * server refuses independently and is what actually decides.
 *
 * ── WHAT HAS MOVED ──
 *
 * Slice ADM-S1: Directory and Groups, to `/admin/directory` and `/admin/groups`
 * (design section 9), with `/directory` and `/groups` kept as aliases.
 *
 * Slice ADM-S2 (card 94e78d19): Identities, Access grants, Services and
 * Appearance, to `/admin/identities`, `/admin/access`, `/admin/services` and
 * `/admin/appearance`, with their old Settings paths kept as aliases. Each
 * keeps EXACTLY the gate its Settings entry had — the catalogue answer for its
 * key, else the root fallback (design F5) — written once below in
 * `ADMIN_CATALOGUE_GATES` and read by the page guard and the sidebar alike.
 *
 * Slice ADM-S3 (card 94e78d19) split the Access manager (design 3.2): Roles
 * and Set password moved onto Identities, the Identity providers editor and
 * the Directory bindings onto Directory, Group roles onto Groups, and the
 * granted-access inventory and the remediation queues onto the new Access
 * review page. Identities therefore gains the `mayChangeRoles` term of the
 * design 5.1 table, and in the SAME change the WHOLE directory part of the
 * page — the list, its count and request-change button, the intro, the table
 * with Disable/Enable, the Create identity wizard and the `?identity=<id>`
 * detail view, found or not — moved behind `identitiesDirectoryVisible`, the
 * gate it had in Settings (design 5.1 rule 7). An operator reaches the page
 * for Roles and Set password and sees none of the directory.
 *
 * Slice ADM-S4 (card 94e78d19) moved Plugins to `/admin/plugins`: the plugin
 * administration panel, and the deployment plugin settings for a session at
 * the floor (Q-C option A). Its gate is the Q-A C x Q-C A cell of the design
 * section 10 table: the board admits `GET /plugin-admin`, or the session is at
 * the floor AND is offered a deployment plugin setting. Settings now holds
 * only personal pages, and the sidebar's Administration group gave way to one
 * Administration link above Settings (`adminAreaVisible`).
 */

export type AdminNavGroupId = 'identity' | 'access' | 'deployment';

export type AdminNavEntryId =
  | 'identities'
  | 'groups'
  | 'directory'
  | 'access-grants'
  | 'access-review'
  | 'access-map'
  | 'services'
  | 'tools'
  | 'plugins'
  | 'appearance'
  | 'digestion'
  | 'forge';

export interface AdminNavGroupMeta {
  id: AdminNavGroupId;
  label: string;
  order: number;
}

/**
 * Who is asking, as the board answered it. Built once by the shell
 * (`hooks/useAdminAudience`) and handed to every guard through outlet context.
 */
export interface AdminNavAudience {
  role: string | null;
  /** `GET /principals/me` -> `scopes`; `null`/`undefined` when not answered. */
  scopes: string[] | null | undefined;
  /** `GET /principals/me` -> `settingsSurfaces`; `null`/`undefined` when not answered. */
  surfaces: SettingsSurfaceVisibility[] | null | undefined;
  /** The Settings shell's root predicate, used only as its fallback (design F5). */
  canManage: boolean;
  /** `GET /plugin-admin` answered 200. Any other outcome is `false` (design 5.1 rule 6). */
  pluginAdmin: boolean;
  /**
   * The plugin registry (`GET /api/plugins`, server-filtered per Account)
   * offers this session at least one deployment plugin setting: "D" in the
   * design section 10 Q-C table. Slice ADM-S4.
   */
  deploymentSettings: boolean;
}

export interface AdminNavEntry {
  id: AdminNavEntryId;
  /**
   * Where the page lives: a string LITERAL, because the catalogue oracles read
   * this file as source (frontend `settingsRouteCensus.test.ts`, backend
   * `settingsSurfaceMenu.test.ts`). Under `/admin/` once a slice has moved it.
   */
  path: string;
  /**
   * The ratified Access-surface key the page's gate reads, or `null` for a
   * page the catalogue does not govern. A literal, for the same reason.
   */
  surfaceKey: string | null;
  label: string;
  description: string;
  icon: LucideIcon;
  group: AdminNavGroupId;
  order: number;
  /** The union of this page's panel gates (design 5.1 rule 1). */
  visible: (audience: AdminNavAudience) => boolean;
}

export const ADMIN_SHELL_PATH = '/admin';

export const adminNavGroups: AdminNavGroupMeta[] = [
  { id: 'identity', label: 'Identity', order: 0 },
  { id: 'access', label: 'Access', order: 1 },
  // Reserved slot (design 3.1): Tools administration has its own design; no route, no entry.
  { id: 'deployment', label: 'Deployment', order: 2 },
];

/** The pages that moved out of Settings in slice ADM-S2, which keep its gate. */
export type AdminCatalogueEntryId = 'identities' | 'access-grants' | 'services' | 'appearance';

/**
 * THE GATE EACH MOVED PAGE HAD IN SETTINGS, unchanged (card 94e78d19; design
 * 5.1 rule 2 and the section 5.1 table). The catalogue answer for the key,
 * else the root fallback (design F5) — the key and fallback of the Settings
 * entry each page had before it moved. The entry's own `surfaceKey` literal
 * must name the same key; `adminNavigation.test.ts` pins that, both ways.
 */
export const ADMIN_CATALOGUE_GATES: Record<AdminCatalogueEntryId, Pick<SettingsNavEntry, 'surfaceKey' | 'fallback'>> = {
  identities: { surfaceKey: 'settings.identities', fallback: 'root' },
  'access-grants': { surfaceKey: 'settings.access-grants', fallback: 'root' },
  // No Access-surface key: its route family is gated in the handler by the
  // authentication kind and a role, which the catalogue cannot state (card
  // 08792425), so it falls back to the root predicate, as it did in Settings.
  services: { surfaceKey: null, fallback: 'root' },
  appearance: { surfaceKey: 'settings.appearance', fallback: 'root' },
};

/** May this Settings-shaped audience see a moved page? Also what the sidebar asks. */
export function adminCatalogueVisible(id: AdminCatalogueEntryId, audience: SettingsNavAudience): boolean {
  return settingsEntryVisible(ADMIN_CATALOGUE_GATES[id], audience);
}

function catalogueGate(id: AdminCatalogueEntryId): (audience: AdminNavAudience) => boolean {
  return (audience) => adminCatalogueVisible(id, { surfaces: audience.surfaces, canManage: audience.canManage });
}

/**
 * THE IDENTITY DIRECTORY'S OWN GUARD (card 94e78d19, slice ADM-S3; design 5.1
 * rule 7, "panel guard rule"). The Identities page is wider than its
 * directory since Roles and Set password moved in: the page admits
 * `mayChangeRoles` too, and an operator holds that. The directory part — the
 * list, its count and request-change button, the intro, the table with
 * Disable/Enable, the Create identity wizard and the `?identity=<id>` detail
 * view in its found and not-found states — keeps exactly the gate it had in
 * Settings: the visible `settings.identities` answer, else the root fallback
 * (design F5). It never relies on the page guard. The board would accept an
 * operator's `POST /principals`; this keeps the dashboard's exposure of it
 * root-only, as it was, and widens nothing.
 */
export function identitiesDirectoryVisible(audience: SettingsNavAudience): boolean {
  return adminCatalogueVisible('identities', audience);
}

/** Roles and Set password (design 3.2): the pinned mirror of the board's role-act list. */
function roleActIssuer(audience: AdminNavAudience): boolean {
  return mayChangeRoles(audience.role, Array.isArray(audience.scopes) ? audience.scopes : null);
}

function hasScope(audience: AdminNavAudience, scope: string): boolean {
  return Array.isArray(audience.scopes) && audience.scopes.includes(scope);
}

/**
 * Groups and Directory (design 5.1 table, correction K2): `GET /groups` and the
 * directory catalogue need `principals:read`; root reaches everything. The
 * same predicate as the Group roles sub-panel on the Access manager.
 */
function principalsReader(audience: AdminNavAudience): boolean {
  return audience.canManage || hasScope(audience, 'principals:read') || hasScope(audience, 'principals:admin');
}

export const adminNavEntries: AdminNavEntry[] = [
  {
    id: 'identities',
    path: '/admin/identities',
    surfaceKey: 'settings.identities',
    label: 'Identities',
    description: 'Accounts, agents and their credentials.',
    icon: Users,
    group: 'identity',
    order: 0,
    // The union of its panel gates (design 5.1 table): the directory's gate,
    // or the Roles and Set password gate (slice ADM-S3).
    visible: (audience) => catalogueGate('identities')(audience) || roleActIssuer(audience),
  },
  {
    id: 'groups',
    path: '/admin/groups',
    surfaceKey: null,
    label: 'Groups',
    description: 'Groups and who belongs to them.',
    icon: UsersRound,
    group: 'identity',
    order: 1,
    visible: principalsReader,
  },
  {
    id: 'directory',
    path: '/admin/directory',
    surfaceKey: null,
    label: 'Directory',
    description: 'Identity providers, sync health and directory groups.',
    icon: Network,
    group: 'identity',
    order: 2,
    visible: principalsReader,
  },
  {
    id: 'access-grants',
    path: '/admin/access',
    surfaceKey: 'settings.access-grants',
    label: 'Access grants',
    description: 'Direct grants over Tasks, Projects and the rest.',
    icon: KeyRound,
    group: 'access',
    order: 0,
    visible: catalogueGate('access-grants'),
  },
  {
    // Slice ADM-S3: the granted-access inventory and the remediation queues
    // from the Access manager, which mounted both for a root session only
    // (design F12). The same root predicate gates the page.
    id: 'access-review',
    path: '/admin/access-review',
    surfaceKey: null,
    label: 'Access review',
    description: 'Who holds what, and the remediation queues.',
    icon: FileKey2,
    group: 'access',
    order: 1,
    visible: (audience) => audience.canManage,
  },
  {
    id: 'access-map',
    path: '/admin/access-map',
    surfaceKey: null,
    label: 'Access map',
    description: 'Interactive active-only relationship and authority map.',
    icon: GitFork,
    group: 'access',
    order: 2,
    visible: principalsReader,
  },
  {
    id: 'services',
    path: '/admin/services',
    surfaceKey: null,
    label: 'Services',
    description: 'Knowledge sources and their registration.',
    icon: Server,
    group: 'deployment',
    order: 0,
    visible: catalogueGate('services'),
  },
  {
    // F9 Tool Registry Slice 2 (E1053, ADMIN-AREA K10): Connector unit
    // dispatch switch, ownership, and local Tool Managers Group.
    id: 'tools',
    path: '/admin/tools',
    surfaceKey: null,
    label: 'Tools',
    description: 'Connector unit dispatch, ownership and Tool Managers Group.',
    icon: Wrench,
    group: 'deployment',
    order: 1,
    visible: (audience) => audience.canManage || roleActIssuer(audience),
  },
  {
    // Slice ADM-S4: the plugin administration panel and, for a session at the
    // floor, the deployment plugin settings (Q-C A). The board decides who may
    // administer plugins (`GET /plugin-admin`, design K3) — it refuses an
    // orchestrator (F17) — so that term follows the probe and not a role list.
    // The page gate is "P, or (floor and D)" (design section 10, row C/A).
    id: 'plugins',
    path: '/admin/plugins',
    surfaceKey: null,
    label: 'Plugins',
    description: 'Plugin availability and shared plugin settings.',
    icon: Plug,
    group: 'deployment',
    order: 2,
    visible: (audience) => audience.pluginAdmin || deploymentPluginSettingsInAdministration(audience),
  },
  {
    id: 'appearance',
    path: '/admin/appearance',
    surfaceKey: 'settings.appearance',
    label: 'Appearance',
    description: 'Deployment-wide branding, logo and default Theme.',
    icon: Palette,
    group: 'deployment',
    order: 3,
    visible: catalogueGate('appearance'),
  },
  {
    id: 'digestion',
    path: '/admin/digestion',
    surfaceKey: null,
    label: 'Digestion',
    description: 'Deployment-wide embeddings, OCR and audio transcription.',
    icon: SlidersHorizontal,
    group: 'deployment',
    order: 4,
    visible: (audience) => audience.canManage,
  },
  {
    id: 'forge',
    path: '/admin/forge',
    surfaceKey: null,
    label: 'Forge',
    description: 'Git forge host and sealed credential declarations for CodeMap.',
    icon: GitFork,
    group: 'deployment',
    order: 5,
    visible: (audience) => audience.canManage,
  },
];

/**
 * THE ENTRIES MOUNTED UNDER `/admin`, by id, in entry order. A slice that moves
 * a page changes its entry's `path` to `/admin/<name>`, adds its id here and
 * its page to `ADMIN_PAGES` in `App.tsx` (a `Record` over this union, so a
 * missing page does not compile), and adds the old path to the alias table in
 * the same commit. The census requires this list to equal the entries whose
 * path is under the shell.
 */
export const ADMIN_PAGE_IDS = ['identities', 'groups', 'directory', 'access-grants', 'access-review', 'access-map', 'services', 'tools', 'plugins', 'appearance', 'digestion', 'forge'] as const;
export type AdminPageId = (typeof ADMIN_PAGE_IDS)[number];

function isAdminPage(entry: AdminNavEntry): entry is AdminNavEntry & { id: AdminPageId } {
  return (ADMIN_PAGE_IDS as readonly string[]).includes(entry.id);
}

/** The entries the shell mounts as its own children. */
export function adminShellEntries(): Array<AdminNavEntry & { id: AdminPageId }> {
  return adminNavEntries.filter(isAdminPage);
}

export function adminEntryVisible(entry: AdminNavEntry, audience: AdminNavAudience): boolean {
  return entry.visible(audience);
}

/** The groups this session sees, each with the entries it sees, both ordered. */
export function visibleAdminGroups(
  audience: AdminNavAudience,
): { group: AdminNavGroupMeta; items: AdminNavEntry[] }[] {
  return [...adminNavGroups]
    .sort((a, b) => a.order - b.order)
    .map((group) => ({
      group,
      items: adminNavEntries
        .filter((entry) => entry.group === group.id && adminEntryVisible(entry, audience))
        .sort((a, b) => a.order - b.order),
    }))
    .filter((section) => section.items.length > 0);
}

/** The admin-page surfaces whose visible answer places a session at the floor (design 5.1 rule 3). */
export const ADMIN_FLOOR_SURFACE_KEYS = ['settings.identities', 'settings.access-grants', 'settings.appearance'] as const;

/**
 * THE ADMINISTRATOR FLOOR (design 5.1 rule 3). Root; or a role in the board's
 * `ROLE_ACT_ISSUER_ROLES`, through the existing pinned mirror; or a visible
 * server answer for an admin-page surface; or an admitted `GET /plugin-admin`.
 * No new list of roles is written here.
 */
export function adminFloor(audience: AdminNavAudience): boolean {
  if (audience.canManage) return true;
  if (mayChangeRoles(audience.role, Array.isArray(audience.scopes) ? audience.scopes : null)) return true;
  if (audience.pluginAdmin) return true;
  const surfaces = audience.surfaces ?? [];
  return ADMIN_FLOOR_SURFACE_KEYS.some((key) => surfaces.some((surface) => surface.key === key && surface.visible));
}

/**
 * Q-A OPTION C: the Administration link, the `/admin` overview and the section
 * menu are for administrators only — the floor, and at least one visible
 * entry (design 5.1 rule 4). Page guards do NOT use this: a session below the
 * floor reaches a page it can use by direct link, without the menu.
 */
export function adminAreaVisible(audience: AdminNavAudience): boolean {
  return adminFloor(audience) && visibleAdminGroups(audience).length > 0;
}

/**
 * WHERE DEPLOYMENT PLUGIN SETTINGS RENDER (slice ADM-S4; design Q-C option A,
 * section 10 row C/A): on Administration -> Plugins for a session at the floor
 * that is offered one, otherwise where they were, in Settings -> Plugin
 * settings. Nobody loses one. The in-page redirect on `/settings/plugins`
 * (design section 4 rule 5) fires exactly when this holds.
 */
export function deploymentPluginSettingsInAdministration(audience: AdminNavAudience): boolean {
  return audience.deploymentSettings && adminFloor(audience);
}

/**
 * Is this session offered at least one deployment plugin setting ("D")? Read
 * from the plugin registry, whose settings entries the server filters per
 * Account (design F18). It names no authority: the server checks every read.
 */
export function offersDeploymentPluginSetting(
  plugins: ReadonlyArray<{ schema_version?: string; settings?: ReadonlyArray<{ scope: string }> }>,
): boolean {
  return plugins.some((plugin) => plugin.schema_version === 'rh.plugin/1'
    && (plugin.settings ?? []).some((setting) => setting.scope === 'deployment'));
}

/**
 * The audience from the board's answers. `canManage` is the Settings shell's
 * own predicate (root scope, or role admin/orchestrator when scopes were not
 * answered), so both shells fall back the same way.
 */
export function adminAudienceFrom(
  principal: {
    me: { role?: string | null } | null | undefined;
    scopes: string[] | null | undefined;
    settingsSurfaces: SettingsSurfaceVisibility[] | null | undefined;
  },
  pluginAdmin: boolean,
  deploymentSettings = false,
): AdminNavAudience {
  const role = principal.me?.role ?? null;
  const canManage = Array.isArray(principal.scopes)
    ? principal.scopes.includes('root')
    : role === 'admin' || role === 'orchestrator';
  return {
    role,
    scopes: principal.scopes,
    surfaces: principal.settingsSurfaces,
    canManage,
    pluginAdmin,
    deploymentSettings,
  };
}
