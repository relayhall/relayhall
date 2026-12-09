/**
 * THE REDIRECT MAP — every path this card moved, and where it now lands.
 *
 * Card `d0f030a9`, contract `8dbc0b81` "Compatibility and deep-link contract".
 * A bookmark, a notification link and a pasted approval deep link must all keep
 * working, so a moved route is never deleted: it becomes an alias that replaces
 * itself in history with its target.
 *
 * TWO PROPERTIES, both drilled in `settingsRouteAliases.test.tsx`:
 *
 *  1. THE QUERY AND THE FRAGMENT SURVIVE. The aliases this shell replaced used
 *     a bare `<Navigate to="/settings/appearance" replace />`, whose target is
 *     a STRING: `?approval=<id>` and `#section` were dropped on the floor, so
 *     an Access-manager deep link mailed to a person arrived as a bare page.
 *     `settingsAliasTarget` carries both across.
 *  2. NO ALIAS IS A TARGET. A map where one entry's `to` is another's `from`
 *     is a redirect loop one refactor away; the census refuses it.
 *
 * An alias carries NO AUTHORITY. It is a client-side path rewrite: the login
 * wall, the route stage and the Access-surface arm all still decide the target,
 * and a person who follows a link to a surface they may not see meets the
 * shell's own refusal, not the page — `settingsEntryConcealed` in
 * `settingsNavigation`, which round-1 review P1 is the reason this sentence is
 * now true rather than merely intended.
 */
export interface SettingsRouteAlias {
  /** The path as it was published. */
  from: string;
  /** The path it resolves to now, or a choice of paths made from the location. */
  to: string | AliasTargetChoice;
  /** Why it exists — read by nobody but the person reading this file. */
  note: string;
  /**
   * Router state handed to the target on the replacing navigation (card
   * 94e78d19, slice ADM-S3; design section 4 rule 4). It is never a query
   * marker: a marker would break rule 1 and end up in bookmarks. It carries no
   * authority; the target decides what, if anything, it shows for it.
   */
  state?: { movedFrom: string };
}

/**
 * A TARGET CHOSEN FROM THE LOCATION (card 5f1e5cdb, slice ADM-S1; design
 * section 4 rule 2). A function cannot be read by a census, so the row
 * DECLARES every path it can return: the census checks each declared path,
 * and `settingsAliasTarget` refuses to land anywhere undeclared. The query
 * and the fragment are carried across exactly as for a string target.
 */
export interface AliasTargetChoice {
  paths: readonly string[];
  pick: (location: { search?: string; hash?: string }) => string;
}

export const SETTINGS_ROUTE_ALIASES: readonly SettingsRouteAlias[] = [
  {
    from: '/preferences',
    to: '/settings/preferences',
    note: 'RH-UI.2 put the personal preferences page at the sidebar root; this card moves it into the Settings shell as the first Preferences entry.',
  },
  {
    from: '/appearance',
    to: '/admin/appearance',
    note: 'Pre-RH-UI.SETTINGS deployment appearance. Re-targeted by card 94e78d19 (slice ADM-S2) straight to the page, since its old target is now an alias itself.',
  },
  {
    from: '/principals',
    to: '/admin/identities',
    note: 'Pre-RH-UI.SETTINGS identity directory. Re-targeted by card 94e78d19 (slice ADM-S2, design K6) straight to the page, since its old target is now an alias itself.',
  },
  {
    from: '/directory',
    to: '/admin/directory',
    note: 'Card 5f1e5cdb, slice ADM-S1: the Directory page moved into the Administration shell.',
  },
  {
    from: '/groups',
    to: '/admin/groups',
    note: 'Card 5f1e5cdb, slice ADM-S1: the Groups page moved into the Administration shell.',
  },
  {
    from: '/settings/principals',
    to: '/admin/identities',
    note: 'Card 94e78d19, slice ADM-S2: the Identities page moved into the Administration shell; `?identity=<id>` rides along in the query.',
  },
  {
    from: '/settings/access',
    to: '/admin/access',
    note: 'Card 94e78d19, slice ADM-S2: the Access grants page moved into the Administration shell. The published `/settings/access` value stays and resolves here.',
  },
  {
    from: '/settings/appearance',
    to: '/admin/appearance',
    note: 'Card 94e78d19, slice ADM-S2: the Appearance page moved into the Administration shell.',
  },
  {
    from: '/settings/services',
    to: '/admin/services',
    note: 'Card 94e78d19, slice ADM-S2: the Services page moved into the Administration shell. The published `/settings/services` values stay and resolve here, `?fulfils=` and `?connector=` included.',
  },
  {
    from: '/connections',
    to: '/settings/connections',
    note: 'Convenience top-level alias for Settings -> My connections (preserving query and fragment).',
  },
  {
    from: '/services',
    to: '/admin/services',
    note: 'Convenience top-level alias for Administration -> Services (preserving query and fragment).',
  },
  {
    from: '/agents',
    to: '/settings/agents',
    note: 'Convenience top-level alias for Settings -> Agents and warrants (preserving query and fragment).',
  },
  {
    from: '/settings/access-manager',
    // Design section 4: a stored approval link (the published
    // `/dashboard/settings/access-manager?approval=<id>`, ApprovalService)
    // opens that approval's drawer in the hub, which reads the same
    // parameter; any other visit lands on Agents and warrants. The first
    // declared path is the fail-closed landing.
    to: {
      paths: ['/settings/agents', '/approvals'],
      pick: (location) => (new URLSearchParams(location.search ?? '').get('approval') ? '/approvals' : '/settings/agents'),
    },
    state: { movedFrom: 'access-manager' },
    note: 'Card 94e78d19, slice ADM-S3: the Access manager was split. Its personal panels are Agents and warrants, its approvals queue is the hub, and its administrator panels are on the Administration pages.',
  },
] as const;

/** Every path an alias can resolve to — one for a string row, each declared path for a choice. */
export function aliasTargets(alias: SettingsRouteAlias): readonly string[] {
  return typeof alias.to === 'string' ? [alias.to] : alias.to.paths;
}

/** The alias target with the caller's query string and fragment carried over. */
export function settingsAliasTarget(
  alias: SettingsRouteAlias,
  location: { search?: string; hash?: string },
): string {
  let path: string;
  if (typeof alias.to === 'string') {
    path = alias.to;
  } else {
    // Fail closed: a pick outside the declared paths lands on the first
    // declared one, never on a path the census did not check.
    const picked = alias.to.pick(location);
    path = alias.to.paths.includes(picked) ? picked : alias.to.paths[0];
  }
  return `${path}${location.search ?? ''}${location.hash ?? ''}`;
}

/**
 * THE NO-LOOP CENSUS over every possible target (design section 4 rule 2):
 * no target of any row, either branch of a choice included, is any row's
 * source, and no source is claimed twice. Returns one sentence per problem.
 */
export function aliasLoopProblems(table: readonly SettingsRouteAlias[]): string[] {
  const problems: string[] = [];
  const sources = new Set<string>();
  for (const alias of table) {
    if (sources.has(alias.from)) problems.push(`'${alias.from}' is claimed by more than one alias`);
    sources.add(alias.from);
  }
  for (const alias of table) {
    for (const target of aliasTargets(alias)) {
      if (sources.has(target)) problems.push(`'${alias.from}' can resolve to '${target}', which is itself an alias`);
    }
  }
  return problems;
}
