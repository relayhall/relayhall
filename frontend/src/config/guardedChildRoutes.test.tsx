/**
 * THE GENERIC GUARDED-CHILD FACTORY (card 5f1e5cdb, slice ADM-S1; design
 * section 3.1): `settingsRoutes.tsx` used to hold the only route generator, and
 * the Administration shell needs the same one over a different prefix.
 *
 * TWO PROPERTIES.
 *
 *  1. SETTINGS IS BYTE-IDENTICAL. The snapshot below was written from the
 *     generator as it stood BEFORE the factory existed (design section 7.1 S1:
 *     "a snapshot of the generated Settings children before and after"). It is
 *     an inline literal, not a file the runner rewrites, so a drift is a red
 *     test rather than an updated snapshot.
 *  2. THE PREFIX IS THE SHELL'S. A child whose path is not under the prefix is
 *     refused when the table is built, so a shell cannot mount a page outside
 *     its own space.
 */
import { describe, expect, test } from 'vitest';
import type React from 'react';
import { settingsChildRoutes } from './settingsRoutes';
import { childRoutePath, guardedChildRoutes } from './guardedChildRoutes';

/** One generated route as plain data: what React Router reads from it. */
function describeRoute(route: React.ReactElement) {
  const props = route.props as {
    path?: string;
    element?: { type?: { name?: string }; props?: { entry?: { id?: string }; children?: unknown } };
  };
  return {
    key: route.key,
    path: props.path,
    guard: props.element?.type?.name ?? null,
    entry: props.element?.props?.entry?.id ?? null,
    page: (props.element?.props?.children as { props?: { children?: unknown } } | undefined)?.props?.children ?? null,
  };
}

describe('the Settings children are unchanged by the generic factory', () => {
  test('snapshot of the generated Settings children', () => {
    const generated = settingsChildRoutes((entry) => <span>{`page:${entry.id}`}</span>).map(describeRoute);
    expect(JSON.stringify(generated)).toBe(JSON.stringify([
      { key: 'plugins', path: 'plugins', guard: 'SettingsEntryGuard', entry: 'plugins', page: 'page:plugins' },
      { key: 'preferences', path: 'preferences', guard: 'SettingsEntryGuard', entry: 'preferences', page: 'page:preferences' },
      { key: 'connections', path: 'connections', guard: 'SettingsEntryGuard', entry: 'connections', page: 'page:connections' },
      // Card 94e78d19 (slice ADM-S3): the access-manager row is now agents,
      // at its new path; the three rows before it are byte-identical to the
      // S1 snapshot.
      { key: 'agents', path: 'agents', guard: 'SettingsEntryGuard', entry: 'agents', page: 'page:agents' },
      // Card 94e78d19 (slice ADM-S2): the access-grants, identities, appearance
      // and services rows left with their pages for the Administration shell.
    ]));
  });
});

describe('guardedChildRoutes over any prefix', () => {
  function Guard({ children }: { entry: { id: string }; children?: React.ReactNode }) {
    return <>{children}</>;
  }
  const entries = [
    { id: 'one', path: '/shell/one' },
    { id: 'two', path: '/shell/two/deeper' },
  ];

  test('one route per entry, relative to the prefix, each wrapped in the guard for its own entry', () => {
    const routes = guardedChildRoutes(
      '/shell',
      entries,
      (entry, page) => <Guard entry={entry}>{page}</Guard>,
      (entry) => `page:${entry.id}`,
    );
    expect(routes.map((route) => (route.props as { path: string }).path)).toEqual(['one', 'two/deeper']);
    expect(routes.map((route) => route.key)).toEqual(['one', 'two']);
    for (const [index, route] of routes.entries()) {
      const element = (route.props as { element: React.ReactElement }).element;
      expect(element.type).toBe(Guard);
      expect((element.props as { entry: { id: string } }).entry).toBe(entries[index]);
      expect((element.props as { children: unknown }).children).toBe(`page:${entries[index].id}`);
    }
  });

  test('a child outside the prefix is refused, including a look-alike prefix', () => {
    expect(() => childRoutePath('/shell', '/elsewhere/one')).toThrow(/not under \/shell/);
    expect(() => childRoutePath('/shell', '/shellfish/one')).toThrow(/not under \/shell/);
    expect(() => childRoutePath('/shell', '/shell')).toThrow(/not under \/shell/);
    expect(() => guardedChildRoutes('/shell', [{ id: 'x', path: '/other/x' }], (_e, page) => <>{page}</>, () => null))
      .toThrow(/not under \/shell/);
  });

  test('childRoutePath strips exactly the prefix and its slash', () => {
    expect(childRoutePath('/settings', '/settings/access')).toBe('access');
    expect(childRoutePath('/admin', '/admin/groups')).toBe('groups');
  });
});
