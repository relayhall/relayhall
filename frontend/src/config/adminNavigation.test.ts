/**
 * THE ADMINISTRATION AREA AS DATA (card 5f1e5cdb, slice ADM-S1; design
 * sections 3.1 and 5, ratified with Q-A option C).
 *
 * WHAT THESE PIN.
 *
 *  1. THE FLOOR (design 5.1 rule 3) is root, or a role the board lets change
 *     roles (`mayChangeRoles`, the pinned mirror), or a visible server answer
 *     for an admin-page surface, or an admitted `GET /plugin-admin`. No new
 *     role list: the test asserts the floor through the mirror, not a copy.
 *  2. Q-A C. The floor gates ONLY the Administration link, the overview and the
 *     section menu (`adminAreaVisible`). A member who can read Groups and
 *     Directory is below the floor and is not offered the area.
 *  3. EVERY ENTRY KEEPS ITS PAGE'S CURRENT GATE (design 5.1 rule 2). Slice
 *     ADM-S1 moved Directory and Groups; slice ADM-S2 (card 94e78d19) moved
 *     Identities, Access grants, Services and Appearance, each with exactly
 *     the gate its Settings entry had; slice ADM-S4 moved Plugins.
 *  4. FAIL CLOSED. No settings answer falls back to the root predicate; a
 *     refused probe is not an admission.
 */
import { describe, expect, test } from 'vitest';
import {
  ADMIN_CATALOGUE_GATES,
  ADMIN_FLOOR_SURFACE_KEYS,
  ADMIN_PAGE_IDS,
  ADMIN_SHELL_PATH,
  AdminNavAudience,
  adminAreaVisible,
  adminAudienceFrom,
  adminCatalogueVisible,
  adminEntryVisible,
  adminFloor,
  adminNavEntries,
  adminNavGroups,
  adminShellEntries,
  deploymentPluginSettingsInAdministration,
  identitiesDirectoryVisible,
  offersDeploymentPluginSetting,
  visibleAdminGroups,
} from './adminNavigation';
import { ROLE_ACT_ISSUER_ROLES, mayChangeRoles } from '../utils/administratorSession';
import { settingsEntryVisible, settingsNavEntries } from './settingsNavigation';
import type { SettingsNavEntry } from './settingsNavigation';

/** Scopes a login session derives per role (backend `identityScopes.ts`), reduced to what the gates read. */
const ROLE_SCOPES: Record<string, string[]> = {
  admin: ['root'],
  orchestrator: ['root'],
  operator: ['principals:read', 'principals:admin', 'services:read', 'tasks:read'],
  editor: ['principals:read', 'services:read', 'tasks:read'],
  viewer: ['principals:read', 'tasks:read'],
  none: [],
};

interface Overrides {
  role?: string | null;
  scopes?: string[] | null;
  surfaces?: AdminNavAudience['surfaces'];
  pluginAdmin?: boolean;
  deploymentSettings?: boolean;
}

/** A session as `GET /principals/me` and the probe would describe it. */
function audience(role: string | null, overrides: Overrides = {}): AdminNavAudience {
  const hasPrincipal = role !== null || 'role' in overrides;
  const principalRole = 'role' in overrides ? overrides.role ?? null : (role === 'none' ? null : role);
  return adminAudienceFrom(
    {
      me: hasPrincipal ? { role: principalRole } : null,
      scopes: 'scopes' in overrides ? overrides.scopes : (role ? ROLE_SCOPES[role] : null),
      settingsSurfaces: overrides.surfaces ?? null,
    },
    overrides.pluginAdmin ?? false,
    overrides.deploymentSettings ?? false,
  );
}

function visibleIds(a: AdminNavAudience): string[] {
  return adminNavEntries.filter((entry) => adminEntryVisible(entry, a)).map((entry) => entry.id);
}

describe('the floor (design 5.1 rule 3)', () => {
  test('root and every role in the pinned mirror pass; a member does not', () => {
    expect(adminFloor(audience('admin'))).toBe(true);
    expect(adminFloor(audience('orchestrator'))).toBe(true);
    for (const role of ROLE_ACT_ISSUER_ROLES) {
      expect(adminFloor(audience(null, { role, scopes: [] })), role).toBe(true);
    }
    expect(adminFloor(audience('editor'))).toBe(false);
    expect(adminFloor(audience('viewer'))).toBe(false);
    expect(adminFloor(audience('none'))).toBe(false);
    expect(adminFloor(audience(null))).toBe(false);
  });

  test('a visible server answer for an admin-page surface lifts a member to the floor', () => {
    for (const key of ADMIN_FLOOR_SURFACE_KEYS) {
      expect(adminFloor(audience('editor', { surfaces: [{ key, visible: true }] })), key).toBe(true);
      expect(adminFloor(audience('editor', { surfaces: [{ key, visible: false }] })), key).toBe(false);
    }
    // A surface that is not an admin page does not count.
    expect(adminFloor(audience('editor', { surfaces: [{ key: 'settings.preferences', visible: true }] }))).toBe(false);
    expect(adminFloor(audience('editor', { surfaces: [{ key: 'settings.access-manager', visible: true }] }))).toBe(false);
  });

  test('the floor surface keys are the three admin-page keys the design names', () => {
    expect([...ADMIN_FLOOR_SURFACE_KEYS].sort()).toEqual(['settings.access-grants', 'settings.appearance', 'settings.identities']);
  });

  test('an admitted plugin-admin probe lifts a member to the floor; a refused one does not', () => {
    expect(adminFloor(audience('editor', { pluginAdmin: true }))).toBe(true);
    expect(adminFloor(audience('editor', { pluginAdmin: false }))).toBe(false);
  });
});

describe('Q-A C: the link, overview and menu are for administrators only', () => {
  test('a principals:read member sees Groups and Directory entries but is not offered the area', () => {
    for (const role of ['editor', 'viewer']) {
      const a = audience(role);
      expect(visibleIds(a), role).toEqual(['groups', 'directory', 'access-map']);
      expect(adminAreaVisible(a), role).toBe(false);
    }
  });

  test('admin, orchestrator and operator are offered the area', () => {
    expect(adminAreaVisible(audience('admin'))).toBe(true);
    expect(adminAreaVisible(audience('orchestrator'))).toBe(true);
    expect(adminAreaVisible(audience('operator'))).toBe(true);
  });

  test('no role and no principal: nothing at all', () => {
    expect(visibleIds(audience('none'))).toEqual([]);
    expect(adminAreaVisible(audience('none'))).toBe(false);
    expect(visibleIds(audience(null))).toEqual([]);
    expect(adminAreaVisible(audience(null))).toBe(false);
  });

  test('the floor alone is not enough: an empty area is not offered', () => {
    // Card 94e78d19 (slice ADM-S3): since Identities admits every role-act
    // issuer, no real session reaches the floor with nothing to see — an
    // operator with no scopes still has Identities (Roles and Set password).
    const operator = audience(null, { role: 'operator', scopes: [] });
    expect(adminFloor(operator)).toBe(true);
    expect(visibleIds(operator)).toEqual(['identities', 'tools']);
    expect(adminAreaVisible(operator)).toBe(true);
  });
});

describe('every entry keeps the gate of the page it links to (design 5.1 rule 2)', () => {
  test('root sees every entry; the plugins entry follows the probe, not root', () => {
    expect(visibleIds(audience('admin'))).toEqual(
      ['identities', 'groups', 'directory', 'access-grants', 'access-review', 'access-map', 'services', 'tools', 'appearance', 'digestion', 'forge'],
    );
    expect(visibleIds(audience('admin', { pluginAdmin: true }))).toEqual(
      ['identities', 'groups', 'directory', 'access-grants', 'access-review', 'access-map', 'services', 'tools', 'plugins', 'appearance', 'digestion', 'forge'],
    );
  });

  test('an operator: Identities (Roles and Set password), Groups, Directory and, when the board admits it, Plugins', () => {
    expect(visibleIds(audience('operator'))).toEqual(['identities', 'groups', 'directory', 'access-map', 'tools']);
    expect(visibleIds(audience('operator', { pluginAdmin: true }))).toEqual(['identities', 'groups', 'directory', 'access-map', 'tools', 'plugins']);
  });

  /**
   * The Settings entries these pages had at the ADM-S1 base (f43082e2),
   * copied as literals: the gate after the move is compared with the gate
   * before it, not with a value the move itself could have changed.
   */
  const BEFORE: Record<'identities' | 'access-grants' | 'appearance' | 'services', Pick<SettingsNavEntry, 'surfaceKey' | 'fallback'>> = {
    identities: { surfaceKey: 'settings.identities', fallback: 'root' },
    'access-grants': { surfaceKey: 'settings.access-grants', fallback: 'root' },
    appearance: { surfaceKey: 'settings.appearance', fallback: 'root' },
    services: { surfaceKey: null, fallback: 'root' },
  };

  test('a moved page keeps exactly the gate its Settings entry had, answer and fallback alike', () => {
    for (const id of ['identities', 'access-grants', 'appearance', 'services'] as const) {
      const admin = adminNavEntries.find((entry) => entry.id === id)!;
      const before = BEFORE[id];
      // The entry's literal key (what the catalogue oracles read) is the key its gate reads.
      expect(admin.surfaceKey, id).toBe(before.surfaceKey);
      expect(ADMIN_CATALOGUE_GATES[id], id).toEqual(before);
      // Nothing left behind: the page is no longer a Settings entry.
      expect(settingsNavEntries.some((entry) => (entry.id as string) === id), id).toBe(false);
      for (const a of [
        audience('admin'), audience('orchestrator'), audience('editor'), audience('operator'), audience('viewer'),
        audience('none'), audience(null), audience('admin', { scopes: null }), audience('operator', { scopes: null }),
        audience('editor', before.surfaceKey ? { surfaces: [{ key: before.surfaceKey, visible: true }] } : {}),
        audience('operator', before.surfaceKey ? { surfaces: [{ key: before.surfaceKey, visible: true }] } : {}),
        audience('operator', before.surfaceKey ? { surfaces: [{ key: before.surfaceKey, visible: false }] } : {}),
        audience('admin', before.surfaceKey ? { surfaces: [{ key: before.surfaceKey, visible: false }] } : {}),
        audience('admin', { surfaces: [] }), audience('operator', { surfaces: [] }),
      ]) {
        const expected = settingsEntryVisible(before, { surfaces: a.surfaces, canManage: a.canManage });
        // The gate it had in Settings is kept exactly — for Identities as the
        // directory's own guard (slice ADM-S3, design 5.1 rule 7), whose page
        // also admits the Roles and Set password gate.
        expect(adminCatalogueVisible(id, { surfaces: a.surfaces, canManage: a.canManage }), id).toBe(expected);
        const pageGate = id === 'identities'
          ? expected || mayChangeRoles(a.role, Array.isArray(a.scopes) ? a.scopes : null)
          : expected;
        expect(adminEntryVisible(admin, a), id).toBe(pageGate);
        if (id === 'identities') {
          expect(identitiesDirectoryVisible({ surfaces: a.surfaces, canManage: a.canManage }), id).toBe(expected);
        }
      }
    }
    // Not vacuous: the answer decides, both ways.
    const grants = adminNavEntries.find((entry) => entry.id === 'access-grants')!;
    expect(adminEntryVisible(grants, audience('editor', { surfaces: [{ key: 'settings.access-grants', visible: true }] }))).toBe(true);
    expect(adminEntryVisible(grants, audience('admin', { surfaces: [{ key: 'settings.access-grants', visible: false }] }))).toBe(false);
    expect(adminEntryVisible(grants, audience('editor'))).toBe(false);
  });

  test('Identities admits an operator for Roles and Set password; its directory stays root-only, as in Settings (ADM-S3)', () => {
    const identities = adminNavEntries.find((entry) => entry.id === 'identities')!;
    for (const a of [
      audience('operator'),
      audience('operator', { surfaces: [{ key: 'settings.identities', visible: false }] }),
      audience('operator', { scopes: null }),
    ]) {
      expect(adminEntryVisible(identities, a)).toBe(true);
      expect(identitiesDirectoryVisible({ surfaces: a.surfaces, canManage: a.canManage })).toBe(false);
    }
    expect(adminEntryVisible(identities, audience('admin'))).toBe(true);
    expect(identitiesDirectoryVisible({ surfaces: null, canManage: true })).toBe(true);
    // A member is neither.
    expect(adminEntryVisible(identities, audience('editor'))).toBe(false);
    expect(adminEntryVisible(identities, audience('viewer'))).toBe(false);
  });

  test('Access review: root only, as its two panels were in the Access manager (ADM-S3)', () => {
    const review = adminNavEntries.find((entry) => entry.id === 'access-review')!;
    expect(adminEntryVisible(review, audience('admin'))).toBe(true);
    expect(adminEntryVisible(review, audience('orchestrator'))).toBe(true);
    expect(adminEntryVisible(review, audience(null, { role: 'orchestrator', scopes: null }))).toBe(true);
    for (const role of ['operator', 'editor', 'viewer', 'none']) {
      expect(adminEntryVisible(review, audience(role)), role).toBe(false);
    }
    expect(adminEntryVisible(review, audience('operator', { pluginAdmin: true }))).toBe(false);
  });

  test('Groups and Directory: root, or principals:read or principals:admin', () => {
    for (const id of ['groups', 'directory', 'access-map']) {
      const entry = adminNavEntries.find((candidate) => candidate.id === id)!;
      expect(adminEntryVisible(entry, audience(null, { scopes: ['principals:read'] }))).toBe(true);
      expect(adminEntryVisible(entry, audience(null, { scopes: ['principals:admin'] }))).toBe(true);
      expect(adminEntryVisible(entry, audience(null, { scopes: ['root'] }))).toBe(true);
      expect(adminEntryVisible(entry, audience(null, { scopes: ['tasks:read'] }))).toBe(false);
      // Unanswered scopes fall back to the root predicate, as Settings does.
      expect(adminEntryVisible(entry, audience(null, { role: 'orchestrator', scopes: null }))).toBe(true);
      expect(adminEntryVisible(entry, audience(null, { role: 'editor', scopes: null }))).toBe(false);
    }
  });

  test('every moved page lives under /admin, Plugins too since slice ADM-S4', () => {
    expect(Object.fromEntries(adminNavEntries.map((entry) => [entry.id, entry.path]))).toEqual({
      identities: '/admin/identities',
      groups: '/admin/groups',
      directory: '/admin/directory',
      'access-grants': '/admin/access',
      'access-review': '/admin/access-review',
      'access-map': '/admin/access-map',
      services: '/admin/services',
      tools: '/admin/tools',
      plugins: '/admin/plugins',
      appearance: '/admin/appearance',
      digestion: '/admin/digestion',
      forge: '/admin/forge',
    });
  });
});

/**
 * PLUGINS (card 94e78d19, slice ADM-S4; design section 10, the Q-A C x Q-C A
 * row). P = the board admits `GET /plugin-admin`; D = this session is offered
 * a deployment plugin setting. Page gate "P, or (floor and D)"; menu "floor
 * and (P or D)"; deployment settings on `/admin/plugins` for "floor and D",
 * else on `/settings/plugins`.
 */
describe('Plugins: the board admits plugin administration, or the floor is offered a deployment setting', () => {
  const plugins = adminNavEntries.find((entry) => entry.id === 'plugins')!;

  test('an operator the board admits reaches Plugins; the page is in its menu', () => {
    const operator = audience('operator', { pluginAdmin: true });
    expect(adminEntryVisible(plugins, operator)).toBe(true);
    expect(visibleAdminGroups(operator).flatMap(({ items }) => items.map((item) => item.id))).toContain('plugins');
  });

  test('an orchestrator is refused by the board (F17): not offered Plugins unless offered a deployment setting', () => {
    const orchestrator = audience('orchestrator', { pluginAdmin: false });
    expect(adminEntryVisible(plugins, orchestrator)).toBe(false);
    expect(visibleAdminGroups(orchestrator).flatMap(({ items }) => items.map((item) => item.id))).not.toContain('plugins');
    // With a deployment setting offered, the page shows it that setting (the
    // administration panel on it still asks the board, which refuses).
    const withSetting = audience('orchestrator', { pluginAdmin: false, deploymentSettings: true });
    expect(adminEntryVisible(plugins, withSetting)).toBe(true);
    expect(deploymentPluginSettingsInAdministration(withSetting)).toBe(true);
  });

  test('below the floor a deployment setting stays in Settings: no Plugins page, no menu', () => {
    for (const role of ['editor', 'viewer', 'none']) {
      const member = audience(role, { deploymentSettings: true });
      expect(adminEntryVisible(plugins, member), role).toBe(false);
      expect(deploymentPluginSettingsInAdministration(member), role).toBe(false);
      expect(adminAreaVisible(member), role).toBe(false);
    }
  });

  test('deployment settings render in Administration exactly for the floor and D', () => {
    expect(deploymentPluginSettingsInAdministration(audience('admin', { deploymentSettings: true }))).toBe(true);
    expect(deploymentPluginSettingsInAdministration(audience('admin'))).toBe(false);
    expect(deploymentPluginSettingsInAdministration(audience('operator', { deploymentSettings: true }))).toBe(true);
    expect(deploymentPluginSettingsInAdministration(audience('editor', { pluginAdmin: true, deploymentSettings: true }))).toBe(true);
  });

  test('D is read from the registry: an rh.plugin/1 plugin with a deployment-scoped entry', () => {
    expect(offersDeploymentPluginSetting([])).toBe(false);
    expect(offersDeploymentPluginSetting([{ schema_version: 'rh.plugin/1', settings: [{ scope: 'personal' }] }])).toBe(false);
    expect(offersDeploymentPluginSetting([{ settings: [{ scope: 'deployment' }] }])).toBe(false);
    expect(offersDeploymentPluginSetting([{ schema_version: 'rh.plugin/1' }])).toBe(false);
    expect(offersDeploymentPluginSetting([
      { schema_version: 'rh.plugin/1', settings: [{ scope: 'personal' }] },
      { schema_version: 'rh.plugin/1', settings: [{ scope: 'deployment' }] },
    ])).toBe(true);
  });
});

describe('the shell mounts exactly the entries that live under /admin', () => {
  test('the mounted set is the page-id list, and every mounted entry is under the shell', () => {
    expect(adminShellEntries().map((entry) => entry.id)).toEqual([...ADMIN_PAGE_IDS]);
    for (const entry of adminNavEntries) {
      const underShell = entry.path.startsWith(`${ADMIN_SHELL_PATH}/`);
      expect((ADMIN_PAGE_IDS as readonly string[]).includes(entry.id), entry.id).toBe(underShell);
    }
  });
});

describe('the area is well formed', () => {
  test('ids, paths and labels are unique; every entry sits in a declared group', () => {
    for (const field of ['id', 'path', 'label'] as const) {
      const values = adminNavEntries.map((entry) => entry[field]);
      expect(new Set(values).size, field).toBe(values.length);
    }
    const groups = new Set(adminNavGroups.map((group) => group.id));
    for (const entry of adminNavEntries) expect(groups.has(entry.group)).toBe(true);
  });

  test('visible groups are ordered and never empty', () => {
    const sections = visibleAdminGroups(audience('admin', { pluginAdmin: true }));
    expect(sections.map(({ group }) => group.id)).toEqual(['identity', 'access', 'deployment']);
    for (const { items } of sections) expect(items.length).toBeGreaterThan(0);
    expect(visibleAdminGroups(audience('editor')).map(({ group }) => group.id)).toEqual(['identity', 'access']);
  });

  test('no unshipped reserved slot remains: Access review, Access map, and Tools are all real pages', () => {
    const labels = adminNavEntries.map((entry) => entry.label.toLowerCase());
    expect(labels).toContain('access map');
    expect(labels).toContain('access review');
    expect(labels).toContain('tools');
  });
});
