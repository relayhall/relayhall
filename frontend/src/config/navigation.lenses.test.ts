/**
 * PER-LENS NAVIGATION, as data (RH-LENSES-d, card 4e159741; design 96f0bd3d
 * s8.4). The sidebar's sections are offered by the caller's lenses: the
 * manager lens offers My team, and a member's sections are everyone's.
 *
 * Card 94e78d19 (slice ADM-S4; design "One Administration area" v3, sections
 * 3.1, 5.1 rules 3, 4 and 6, and 9): the admin lens's Administration GROUP is
 * gone. The administrator pages are in the Administration area, which the
 * Sidebar offers by ONE link above Settings, decided by the area's own rule
 * from the board's answers (`Sidebar.lenses.test.tsx` pins that link). The
 * lens API stays; it no longer drives the menu.
 */
import { describe, expect, test } from 'vitest';
import {
  MEMBER_AUDIENCE,
  getHeroNavItems,
  getSidebarGroups,
  navGroups,
  navigationItems,
  type NavAudience,
} from './navigation';
import { readLensesBody, MEMBER_ONLY } from '../types/lenses';

const ADMIN_LENSES = { lenses: ['member', 'admin'], admin: true } as const;

const admin = (): NavAudience => ({
  lenses: { lenses: [...ADMIN_LENSES.lenses], admin: true },
});

const groupIds = (audience?: NavAudience) => getSidebarGroups(audience).map(({ group }) => group.id);
const itemIds = (audience?: NavAudience) => getSidebarGroups(audience).flatMap(({ items }) => items.map((item) => item.id));

describe('the sidebar has no Administration group (slice ADM-S4)', () => {
  test('no group and no entry is administration, for any lens', () => {
    expect(navGroups.map((group) => group.id)).toEqual(['main', 'workspace']);
    expect(groupIds(MEMBER_AUDIENCE)).not.toContain('administration');
    expect(groupIds(admin())).not.toContain('administration');
    for (const item of navigationItems) {
      expect({ id: item.id, path: item.path.startsWith('/admin') || item.path.startsWith('/settings') })
        .toEqual({ id: item.id, path: false });
    }
  });

  test('the admin lens offers exactly the member sections: it adds nothing to the menu', () => {
    const memberItems = itemIds(MEMBER_AUDIENCE);
    expect(memberItems.length).toBeGreaterThan(5);
    expect(itemIds(admin())).toEqual(memberItems);
  });
});

describe('the manager lens offers My team (LENSES-c c1-B, card b5c83682)', () => {
  const MANAGED = { id: 'g-1', name: 'Platform', memberCount: 4, featured: true, role: 'owner' as const };
  const manager = (admin = false): NavAudience => ({
    lenses: { lenses: admin ? ['member', 'manager', 'admin'] : ['member', 'manager'], admin, manager: { stewardedGroups: [MANAGED] } },
  });

  test('a holder of a live Group role is offered My team in the main group; a member and an admin without one are not', () => {
    expect(itemIds(manager())).toContain('team');
    expect(itemIds(manager(true))).toContain('team');
    expect(itemIds(MEMBER_AUDIENCE)).not.toContain('team');
    expect(itemIds(admin())).not.toContain('team');
    const main = getSidebarGroups(manager()).find(({ group }) => group.id === 'main');
    expect(main?.items.map((item) => item.id)).toContain('team');
  });

  test('the manager lens adds My team and nothing else, and never an Administration section', () => {
    const added = itemIds(manager()).filter((id) => !itemIds(MEMBER_AUDIENCE).includes(id));
    expect(added).toEqual(['team']);
    expect(groupIds(manager())).not.toContain('administration');
  });

  test('the manager arm is kept only with the lens AND readable rows', () => {
    const body = { lenses: ['member', 'manager'], admin: false, manager: { stewardedGroups: [MANAGED] } };
    expect(readLensesBody(body)).toStrictEqual(body);
    expect(readLensesBody({ ...body, lenses: ['member'] })).toStrictEqual(MEMBER_ONLY);
    expect(readLensesBody({ lenses: ['member', 'manager'], admin: false })).toStrictEqual(MEMBER_ONLY);
    expect(readLensesBody({ ...body, manager: { stewardedGroups: [{ id: 'g-1' }] } })).toStrictEqual(MEMBER_ONLY);
    expect(readLensesBody({ ...body, manager: { stewardedGroups: [] } })).toStrictEqual(MEMBER_ONLY);
  });

  test('the dashboard hero never offers My team', () => {
    expect(getHeroNavItems().some((item) => item.lens === 'manager')).toBe(false);
  });
});

describe('the lens answer is the server\'s, read defensively', () => {
  test('admin holds only when the body says so in both fields', () => {
    expect(readLensesBody({ lenses: ['member', 'admin'], admin: true }).admin).toBe(true);
    expect(readLensesBody({ lenses: ['member'], admin: true }).admin).toBe(false);
    expect(readLensesBody({ lenses: ['member', 'admin'], admin: false }).admin).toBe(false);
    expect(readLensesBody({ lenses: ['member', 'admin'], admin: 'true' }).admin).toBe(false);
  });

  test('anything unreadable is the member lens', () => {
    for (const body of [null, undefined, 'admin', 7, [], {}, { lenses: 'admin', admin: true }, { lenses: [], admin: true }]) {
      expect(readLensesBody(body)).toStrictEqual(MEMBER_ONLY);
    }
  });

  test('nothing is derived from scopes or roles: a body that carries them changes nothing', () => {
    expect(readLensesBody({ lenses: ['member'], admin: false, scopes: ['root'], role: 'admin' }).admin).toBe(false);
  });
});

describe('AM2-4 / UX: Access map in More navigation for principals:read sessions', () => {
  test('access-map is offered in workspace (More) navigation when scopes include principals:read or root, and hidden otherwise', () => {
    expect(itemIds(MEMBER_AUDIENCE)).not.toContain('access-map');
    expect(itemIds({ lenses: MEMBER_ONLY, scopes: ['tasks:read'] })).not.toContain('access-map');

    const reader = { lenses: MEMBER_ONLY, scopes: ['principals:read', 'tasks:read'] };
    expect(itemIds(reader)).toContain('access-map');
    const readerMain = getSidebarGroups(reader).find(({ group }) => group.id === 'main');
    expect(readerMain?.items.map((i) => i.id)).not.toContain('access-map');
    const readerMore = getSidebarGroups(reader).find(({ group }) => group.id === 'workspace');
    expect(readerMore?.items.map((i) => i.id)).toContain('access-map');

    const root = { lenses: MEMBER_ONLY, scopes: ['root'] };
    expect(itemIds(root)).toContain('access-map');
  });
});
