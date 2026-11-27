// @vitest-environment jsdom
/**
 * THE REDIRECT MAP — one drill per published path this card moved.
 *
 * Contract `8dbc0b81`, "Compatibility and deep-link contract": a bookmark, a
 * notification link and a pasted approval deep link keep working, "without
 * loops or lost query state".
 *
 * THE DEFECT THIS REPLACES was not a missing alias. `/appearance` and
 * `/principals` were already aliased — with a bare, STRING-TARGET navigation,
 * which drops `?approval=…` and `#section` on the floor. An approval deep link
 * mailed to a person therefore arrived as a bare page with the approval id
 * gone, and nothing failed: the redirect worked, the state did not survive it.
 * So the loop assertion alone would have passed on the broken shape, and every
 * case below asserts the QUERY AND THE FRAGMENT as well as the path.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SettingsRouteAlias } from '../pages/SettingsPage';
import {
  SETTINGS_ROUTE_ALIASES,
  SettingsRouteAlias as AliasRow,
  aliasLoopProblems,
  aliasTargets,
  settingsAliasTarget,
} from './settingsRouteAliases';
import { settingsNavEntries } from './settingsNavigation';
import { adminNavEntries } from './adminNavigation';

/**
 * The link-only top-level pages an alias may land on (card 94e78d19, slice
 * ADM-S3): a stored approval link opens the hub, which is no navigation entry
 * (E16) but a literal route of its own. Named, and checked against App.tsx.
 */
const LINK_ONLY_PAGES = ['/approvals'];

/** Every page path a navigation renders: the Settings shell and the Administration shell. */
const ENTRY_PATHS = [...new Set([...settingsNavEntries, ...adminNavEntries].map((entry) => entry.path))];

/** Where a row lands for this query: its one target, or the target its choice picks. */
function landingFor(alias: AliasRow, search: string): string {
  return typeof alias.to === 'string' ? alias.to : alias.to.pick({ search });
}

vi.mock('../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ me: { id: 'p1', role: 'user' }, scopes: ['root'], settingsSurfaces: null, loading: false }),
}));

afterEach(cleanup);

/** Renders the alias table and prints wherever the router lands. */
function Landing() {
  const location = useLocation();
  return <div data-testid="landed">{`${location.pathname}${location.search}${location.hash}`}</div>;
}

function followFrom(entry: string) {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        {SETTINGS_ROUTE_ALIASES.map((alias) => (
          <Route key={alias.from} path={alias.from} element={<SettingsRouteAlias alias={alias} />} />
        ))}
        {[...ENTRY_PATHS, ...LINK_ONLY_PAGES].map((entryPath) => (
          <Route key={entryPath} path={entryPath} element={<Landing />} />
        ))}
        <Route path="*" element={<div data-testid="landed">NO ROUTE</div>} />
      </Routes>
    </MemoryRouter>,
  );
  return screen.getByTestId('landed').textContent;
}

describe('every moved path still resolves — one case per alias', () => {
  // Generated from the map, so an alias added without a drill is impossible
  // and an alias whose drill was deleted fails as a missing case.
  test.each(SETTINGS_ROUTE_ALIASES.map((alias) => [alias.from, aliasTargets(alias)[0]] as const))(
    '%s lands on %s',
    (from, to) => {
      expect(followFrom(from)).toBe(to);
    },
  );

  test.each(SETTINGS_ROUTE_ALIASES.map((alias) => [alias.from, landingFor(alias, '?approval=8f1c2d3e&tab=pending')] as const))(
    '%s carries its query string and fragment across',
    (from, to) => {
      expect(followFrom(`${from}?approval=8f1c2d3e&tab=pending#decision`))
        .toBe(`${to}?approval=8f1c2d3e&tab=pending#decision`);
    },
  );

  test('the Access-manager approval deep link is the one this protects', () => {
    // When this card shipped, /settings/access-manager was not an alias, so
    // the link the notification mails was untouched by it. What WAS at risk
    // is a person landing through a moved path with the same query on it.
    // Card 94e78d19 (slice ADM-S3) made it an alias: its own cases are in
    // pages/AdminAccessSplitS3.test.tsx and below.
    expect(followFrom('/preferences?approval=8f1c2d3e'))
      .toBe('/settings/preferences?approval=8f1c2d3e');
  });
});

describe('the map cannot loop, and every target is real', () => {
  test('no alias target is another alias source', () => {
    // The census first: its sentence names the row, so a failure says which.
    expect(aliasLoopProblems(SETTINGS_ROUTE_ALIASES)).toEqual([]);
    const sources = new Set(SETTINGS_ROUTE_ALIASES.map((alias) => alias.from));
    for (const alias of SETTINGS_ROUTE_ALIASES) {
      for (const target of aliasTargets(alias)) expect(sources.has(target)).toBe(false);
    }
  });

  test('no alias points at itself', () => {
    for (const alias of SETTINGS_ROUTE_ALIASES) expect(aliasTargets(alias)).not.toContain(alias.from);
  });

  test('a stored Access manager approval link opens the hub; any other visit lands on Agents and warrants (ADM-S3)', () => {
    expect(followFrom('/settings/access-manager?approval=8f1c2d3e#d')).toBe('/approvals?approval=8f1c2d3e#d');
    cleanup();
    expect(followFrom('/settings/access-manager?approval=')).toBe('/settings/agents?approval=');
    cleanup();
    expect(followFrom('/settings/access-manager?tab=x#w')).toBe('/settings/agents?tab=x#w');
    cleanup();
    expect(followFrom('/settings/access-manager')).toBe('/settings/agents');
  });

  test('the link-only pages an alias may land on are literal App.tsx routes', () => {
    const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'App.tsx'), 'utf8');
    for (const page of LINK_ONLY_PAGES) expect(app).toContain(`<Route path="${page}" element={<`);
  });

  test('every target is a navigation entry a shell actually renders, or a named link-only page', () => {
    const paths = new Set([...ENTRY_PATHS, ...LINK_ONLY_PAGES]);
    for (const alias of SETTINGS_ROUTE_ALIASES) {
      for (const target of aliasTargets(alias)) expect(paths.has(target)).toBe(true);
    }
  });

  test('no two aliases claim the same source', () => {
    const sources = SETTINGS_ROUTE_ALIASES.map((alias) => alias.from);
    expect(new Set(sources).size).toBe(sources.length);
  });
});

describe('settingsAliasTarget composes the target', () => {
  test('an empty query and fragment add nothing', () => {
    expect(settingsAliasTarget(SETTINGS_ROUTE_ALIASES[0], {})).toBe(SETTINGS_ROUTE_ALIASES[0].to);
    expect(settingsAliasTarget(SETTINGS_ROUTE_ALIASES[0], { search: '', hash: '' }))
      .toBe(SETTINGS_ROUTE_ALIASES[0].to);
  });

  test('the query precedes the fragment, as a URL requires', () => {
    expect(settingsAliasTarget({ from: '/a', to: '/b', note: '' }, { search: '?x=1', hash: '#y' }))
      .toBe('/b?x=1#y');
  });
});

/**
 * FUNCTION TARGETS (card 5f1e5cdb, slice ADM-S1; design section 4 rule 2).
 * A row may choose its target from the location — the Access-manager split in
 * a later slice sends `?approval=<id>` to the hub and everything else to the
 * personal page. A function cannot be read by a census, so a function row
 * DECLARES every path it can return, the census checks every declared path,
 * and resolution refuses to land anywhere undeclared. No production row uses
 * one yet; these drive the mechanism with a synthetic table.
 */
describe('a target chosen from the location', () => {
  const split: AliasRow = {
    from: '/old/manager',
    to: {
      paths: ['/hub', '/personal'],
      pick: (location) => (new URLSearchParams(location.search ?? '').has('approval') ? '/hub' : '/personal'),
    },
    note: 'synthetic',
  };

  test('each branch lands on its own target, with the query and fragment kept', () => {
    expect(settingsAliasTarget(split, { search: '?approval=8f1c2d3e', hash: '#decision' }))
      .toBe('/hub?approval=8f1c2d3e#decision');
    expect(settingsAliasTarget(split, { search: '?tab=x', hash: '' })).toBe('/personal?tab=x');
    expect(settingsAliasTarget(split, {})).toBe('/personal');
  });

  test('every declared target is enumerated for the census', () => {
    expect(aliasTargets(split)).toEqual(['/hub', '/personal']);
    expect(aliasTargets({ from: '/a', to: '/b', note: '' })).toEqual(['/b']);
  });

  test('a pick outside the declared targets lands on the first declared one, never on the undeclared path', () => {
    const rogue: AliasRow = { from: '/old', to: { paths: ['/safe'], pick: () => '/undeclared' }, note: 'synthetic' };
    expect(settingsAliasTarget(rogue, { search: '?q=1' })).toBe('/safe?q=1');
  });

  test('the census refuses a function row whose EITHER branch is another row’s source', () => {
    const second: AliasRow = { from: '/personal', to: '/settings/preferences', note: 'synthetic' };
    expect(aliasLoopProblems([split, second])).toEqual([
      "'/old/manager' can resolve to '/personal', which is itself an alias",
    ]);
    const first: AliasRow = { from: '/hub', to: '/settings/preferences', note: 'synthetic' };
    expect(aliasLoopProblems([split, first])).toEqual([
      "'/old/manager' can resolve to '/hub', which is itself an alias",
    ]);
    expect(aliasLoopProblems([split])).toEqual([]);
  });

  test('the census refuses a row that resolves to itself and a duplicated source', () => {
    expect(aliasLoopProblems([{ from: '/a', to: { paths: ['/a', '/b'], pick: () => '/b' }, note: '' }]))
      .toEqual(["'/a' can resolve to '/a', which is itself an alias"]);
    expect(aliasLoopProblems([{ from: '/a', to: '/b', note: '' }, { from: '/a', to: '/c', note: '' }]))
      .toEqual(["'/a' is claimed by more than one alias"]);
  });

  test('the alias route follows a function row through the router', () => {
    render(
      <MemoryRouter initialEntries={['/old/manager?approval=42#d']}>
        <Routes>
          <Route path={split.from} element={<SettingsRouteAlias alias={split} />} />
          <Route path="/hub" element={<Landing />} />
          <Route path="/personal" element={<Landing />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('landed').textContent).toBe('/hub?approval=42#d');
  });
});
