/**
 * THE SETTINGS ROUTE CENSUS — nothing is reachable that the navigation does
 * not name, and nothing is named that is not reachable.
 *
 * Card `d0f030a9`. A consolidation whose shell and whose router are two
 * hand-kept lists is a consolidation that comes apart one page at a time: a
 * route stays mounted with no way in (a surface only a bookmark reaches), or a
 * navigation entry outlives its page (a link to a 404). Neither shows up in a
 * render test, because a render test is written from the same list.
 *
 * THE ANCHORS ARE OUTSIDE THE CONFIG. This file reads `App.tsx` as SOURCE and
 * `109_access_surfaces.sql` as SOURCE, and compares both against
 * `config/settingsNavigation`. Editing the navigation to agree with itself
 * cannot satisfy either comparison — the router and the ratified Access-surface
 * catalogue are written by different hands, in different languages, in
 * different packages.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, test } from 'vitest';
import { settingsNavEntries, settingsNavGroups, settingsChildRoutePath } from './settingsNavigation';
import { SETTINGS_ROUTE_ALIASES, aliasTargets } from './settingsRouteAliases';
import { SettingsEntryGuard, settingsChildRoutes } from './settingsRoutes';
import { ADMIN_PAGE_IDS, ADMIN_SHELL_PATH, adminNavEntries, adminShellEntries } from './adminNavigation';
import { AdminEntryGuard, AdminUnavailable, adminChildRoutes } from './adminRoutes';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_TSX = path.resolve(HERE, '..', 'App.tsx');
const CATALOGUE_SQL = path.resolve(HERE, '..', '..', '..', 'backend', 'src', 'migrations', '109_access_surfaces.sql');

const appSource = fs.readFileSync(APP_TSX, 'utf8');

/** Source with block and line comments removed — prose is not implementation. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** The body of `<Route path="/settings" …>` in App.tsx, as source. */
function settingsShellBody(): string {
  const open = '<Route path="/settings" element={<SettingsPage />}>';
  const start = appSource.indexOf(open);
  expect(start, 'App.tsx must mount one /settings shell route').toBeGreaterThan(-1);
  const end = appSource.indexOf('\n      </Route>', start);
  expect(end, 'the /settings route must be closed at its own indent').toBeGreaterThan(start);
  return appSource.slice(start + open.length, end);
}

/**
 * THE GENERATED CHILDREN, as the router will see them.
 *
 * ROUND-2 REVIEW P1. This used to be a regex over App.tsx for `<Route path="…"`
 * compared against a second list, and the pair agreeing said nothing about
 * whether the mounted children were GUARDED — which is what the review found
 * they were not. The children are now produced by `settingsChildRoutes`, so
 * this reads the real elements and asks about each one's element, not only its
 * path. A render is still not needed: a `<Route>` is a description.
 */
function generatedChildren(): Array<{ path: string; guardEntryId: string | null; guarded: boolean }> {
  return settingsChildRoutes(() => null).map((route) => {
    const props = route.props as { path?: string; element?: { type?: unknown; props?: { entry?: { id?: string } } } };
    const element = props.element;
    return {
      path: props.path ?? '',
      guarded: Boolean(element) && element!.type === SettingsEntryGuard,
      guardEntryId: element?.props?.entry?.id ?? null,
    };
  });
}

describe('the router mounts the navigation, generated — not a second list of it', () => {
  const children = generatedChildren();

  test('App.tsx mounts the generator and types no child route of its own', () => {
    const body = settingsShellBody();
    expect(body).toContain('{settingsChildRoutes((entry) => SETTINGS_PAGES[entry.id])}');
    // The index route is the only literal `<Route>` left inside the shell. A
    // hand-typed child would be an UNGUARDED child, which is the round-2 P1
    // defect with the guard merely relocated.
    expect(body).toContain('<Route index element={<SettingsIndexRedirect />} />');
    const literalRoutes = [...body.matchAll(/<Route\s+([a-zA-Z]+)/g)].map((m) => m[1]);
    expect(literalRoutes).toEqual(['index']);
  });

  /**
   * ROUND-3 REVIEW RC1, AND THE REGRESS IT NAMES.
   *
   * The case above reads the body BETWEEN the shell route's opener and its
   * closing tag. A SIBLING route — `<Route path="/settings/rogue" …>` written
   * anywhere else in the file — is a settings URL React Router matches as its
   * own branch, reaching neither the shell nor `SettingsEntryGuard`, and the
   * window above cannot see it. The review demonstrated the bypass with
   * `matchRoutes` directly.
   *
   * THE REPAIR IS NOT A WIDER WINDOW. A window is a claim about WHERE a route
   * may be written, and each round has found the next place: round 2 found the
   * spelling the matcher missed, round 3 found the position the census missed.
   * This asks a question with no window in it — every occurrence of the
   * settings prefix in the WHOLE file — so there is no "outside" for the next
   * one to be in.
   */
  test('no route anywhere in App.tsx claims the /settings space except the shell', () => {
    const claims = [...appSource.matchAll(/<Route\s[^>]*?path=(?:"([^"]*)"|\{([^}]*)\})/g)]
      .map((match) => ({ path: match[1] ?? `{${match[2]}}`, at: match.index ?? 0 }));

    // Not vacuous: App.tsx really does mount routes, and one of them is /settings.
    expect(claims.length).toBeGreaterThan(5);

    const settingsClaims = claims.filter((claim) => claim.path === '/settings' || claim.path.startsWith('/settings/'));
    expect(
      settingsClaims.map((claim) => claim.path),
      'exactly one literal route may claim /settings — every child is generated inside it',
    ).toEqual(['/settings']);

    // The generated children mount with RELATIVE paths inside the shell, so a
    // literal absolute `/settings/...` anywhere is by construction a sibling.
    // Say it a second way, in raw text, in case the route regex is ever wrong:
    // the prefix appears once as a route path and otherwise only in strings the
    // navigation and the alias table own.
    const literalPrefixes = [...appSource.matchAll(/path=\{?"(\/settings[^"]*)"/g)].map((m) => m[1]);
    expect(literalPrefixes).toEqual(['/settings']);
  });

  test('the dynamic plugin mount is the one route source the census cannot read', () => {
    // Named rather than left implicit. `pluginRoutes` are supplied at runtime by
    // whatever manifests a deployment installs, so no source read can bound
    // their paths — the review found that `PluginLoader.validateManifest`
    // constrains `api.base_path` and not `ui.routes[].path`, so a manifest can
    // in principle claim a `/settings/...` URL as a sibling of the shell.
    //
    // That was OUT OF THIS CARD'S DELTA and was recorded, not repaired here:
    // the fix belongs in the plugin route namespace, on the loader that
    // validates manifests. Card 5f1e5cdb (slice ADM-S1) made that fix there:
    // `PluginLoader.validateManifest` now refuses a `ui.routes[].path` at or
    // under `/settings`, `/admin` or `/skills` (`pluginUiRouteShellClaim`, pinned by the
    // backend `pluginUiRouteShells.test.ts`). What this case still does is make
    // the dynamic mount VISIBLE — if it ever stops being the only unreadable
    // route source, this fails and someone re-reads the census.
    const dynamicMounts = [...appSource.matchAll(/\{!?\w+ && (\w+)\.map\(/g)].map((m) => m[1]);
    expect(dynamicMounts).toEqual(['pluginRoutes']);
  });

  test('the page map is exhaustive BY TYPE, so a new entry cannot ship without a page', () => {
    // The Record over the id union is the gate: widen it to `string` and a
    // missing page compiles and mounts nothing.
    expect(appSource).toContain('const SETTINGS_PAGES: Record<SettingsNavEntryId, ReactNode> = {');
  });

  test('one generated child per navigation entry, at the entry\'s own path', () => {
    expect(children).toHaveLength(settingsNavEntries.length);
    for (const [index, entry] of settingsNavEntries.entries()) {
      expect(children[index].path).toBe(settingsChildRoutePath(entry));
      expect(`/settings/${children[index].path}`).toBe(entry.path);
    }
  });

  test('EVERY generated child is the concealment guard, for its own entry', () => {
    for (const [index, entry] of settingsNavEntries.entries()) {
      expect(children[index].guarded, `${entry.path} is mounted without SettingsEntryGuard`).toBe(true);
      expect(children[index].guardEntryId).toBe(entry.id);
    }
  });

  test('no duplicate mount, no duplicate entry', () => {
    const paths = children.map((child) => child.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(new Set(settingsNavEntries.map((entry) => entry.path)).size).toBe(settingsNavEntries.length);
  });

  test('the shell has an index route, so /settings itself is never a dead end', () => {
    expect(appSource).toContain('<Route index element={<SettingsIndexRedirect />} />');
  });

  test('nothing in the frontend decides concealment by comparing a pathname', () => {
    // The removed helper by name, and the shape it had. A second matcher
    // beside the router's is the defect class, not one missed spelling.
    //
    // COMMENTS ARE STRIPPED FIRST. Both files EXPLAIN the removed matcher —
    // that is what keeps the next reader from writing it again — and an
    // absence check that cannot tell an explanation from an implementation
    // would push the explanation out of the tree, which is the opposite of
    // what it is for.
    for (const file of ['pages/SettingsPage.tsx', 'config/settingsRoutes.tsx', 'config/settingsNavigation.ts']) {
      const code = withoutComments(fs.readFileSync(path.resolve(HERE, '..', file), 'utf8'));
      expect(code, `${file} still compares a pathname`).not.toContain('location.pathname');
      expect(code, `${file} still calls the removed matcher`).not.toContain('settingsEntryConcealed');
    }
    expect(withoutComments(appSource)).not.toContain('settingsEntryConcealed');
    // ...and the check is not vacuous: the stripper leaves the code it should.
    expect(withoutComments(fs.readFileSync(path.resolve(HERE, 'settingsRoutes.tsx'), 'utf8')))
      .toContain('useOutletContext');
  });
});

describe('the router mounts EVERY alias, generically', () => {
  test('the alias routes are generated from the map rather than typed out', () => {
    // A generated mount cannot omit an entry. A hand-typed list can, and the
    // omission is invisible until somebody follows the dead bookmark.
    expect(appSource).toContain('SETTINGS_ROUTE_ALIASES.map((alias) => (');
    expect(appSource).toContain('path={alias.from}');
    expect(appSource).toContain('element={<SettingsRouteAlias alias={alias} />}');
  });

  test('no alias source is ALSO mounted as a page — that is the redirect loop', () => {
    for (const alias of SETTINGS_ROUTE_ALIASES) {
      expect(
        appSource.includes(`<Route path="${alias.from}" element={<`),
        `${alias.from} is both an alias and a page route`,
      ).toBe(false);
    }
  });

  test('the personal preferences page is mounted inside the shell and nowhere else', () => {
    expect(generatedChildren().map((child) => `/settings/${child.path}`)).toContain('/settings/preferences');
    expect(appSource).not.toContain('<Route path="/preferences" element={<PreferencesPage />} />');
  });
});

/**
 * THE CATALOGUE ORACLE (card 5f1e5cdb, slice ADM-S1; design section 6.4).
 *
 * `109_access_surfaces.sql` seeds each core surface's `menu_path` once, and a
 * later forward migration may change it. Reading 109 alone would let a
 * migration move a menu path the navigation never followed. So each key's
 * `menu_path` is DERIVED: seeded from 109, then folded through every forward
 * migration in ledger (filename) order. Only two statement shapes may touch
 * `access_surfaces.menu_path` after 109:
 *
 *  - THE GUARDED UPDATE of design 6.1:
 *    `UPDATE access_surfaces SET menu_path = '<new>' WHERE key = '<key>'
 *     AND menu_path = '<old>' AND origin = 'core' AND retired_at IS NULL`
 *    — it applies only where the old value still holds;
 *  - A CONFLICT-GUARDED INSERT (`… ON CONFLICT (key) DO NOTHING`), which adds
 *    a key and can never change an existing one (157 adds one, menu_path NULL).
 *
 * Any other statement touching the column fails BY NAME, file and statement.
 *
 * The derived path is then resolved through the alias table and must be an
 * entry of `settingsNavigation.ts` or `adminNavigation.ts`. The two catalogue
 * rows that name no navigation entry (`settings.about` -> `/about`,
 * `settings.shell` -> `/settings`) are filtered by name. Preferences, whose
 * catalogued `/preferences` is an alias, is one instance of the general rule.
 */
const MIGRATIONS_DIR = path.resolve(HERE, '..', '..', '..', 'backend', 'src', 'migrations');
const NON_ENTRY_SURFACES: Record<string, string> = { 'settings.about': '/about', 'settings.shell': '/settings' };

/** SQL with `--` comments removed — prose is not implementation. */
function sqlWithoutComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '');
}

/** key -> menu_path for every core row an INSERT's VALUES list carries. */
function insertedMenuPaths(statement: string): Map<string, string | null> {
  const found = new Map<string, string | null>();
  for (const match of statement.matchAll(/\('(settings\.[\w.-]+)',([\s\S]*?),\s*'core'\)/g)) {
    const menu = match[2].trimEnd().split(',').pop()!.trim();
    found.set(match[1], menu === 'NULL' ? null : menu.replace(/^'|'$/g, ''));
  }
  return found;
}

const GUARDED_UPDATE = new RegExp(
  "^UPDATE\\s+access_surfaces\\s+SET\\s+menu_path\\s*=\\s*'([^']*)'\\s+WHERE\\s+key\\s*=\\s*'([^']+)'"
  + "\\s+AND\\s+menu_path\\s*=\\s*'([^']*)'\\s+AND\\s+origin\\s*=\\s*'core'\\s+AND\\s+retired_at\\s+IS\\s+NULL$",
  'i',
);
const CONFLICT_INSERT = /^INSERT\s+INTO\s+access_surfaces\b[\s\S]*\bON\s+CONFLICT\s*\(\s*key\s*\)\s*DO\s+NOTHING$/i;

interface CatalogueFold {
  paths: Map<string, string | null>;
  /** One sentence per statement that touches `menu_path` in a shape the oracle does not admit. */
  refused: string[];
  /** Files whose statements were folded, for the non-vacuity check. */
  folded: string[];
}

/** Seed from 109, then fold every later forward migration, in filename order. */
function foldCatalogue(seed: string, migrations: Array<{ file: string; sql: string }>): CatalogueFold {
  const paths = insertedMenuPaths(sqlWithoutComments(seed));
  const refused: string[] = [];
  const folded: string[] = [];
  for (const { file, sql } of [...migrations].sort((a, b) => a.file.localeCompare(b.file))) {
    for (const raw of sqlWithoutComments(sql).split(';')) {
      const statement = raw.trim().replace(/\s+/g, ' ');
      if (!/access_surfaces/i.test(statement) || !/menu_path/i.test(statement)) continue;
      const update = statement.match(GUARDED_UPDATE);
      if (update) {
        const [, next, key, old] = update;
        if (paths.get(key) === old) paths.set(key, next);
        folded.push(file);
        continue;
      }
      if (CONFLICT_INSERT.test(statement)) {
        for (const [key, menu] of insertedMenuPaths(statement)) if (!paths.has(key)) paths.set(key, menu);
        folded.push(file);
        continue;
      }
      refused.push(`${file}: an unguarded statement touches access_surfaces.menu_path: ${statement.slice(0, 120)}`);
    }
  }
  return { paths, refused, folded };
}

function forwardMigrations(): Array<{ file: string; sql: string }> {
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^\d{3}_[\w-]+\.sql$/.test(file) && Number(file.slice(0, 3)) > 109)
    .map((file) => ({ file, sql: fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8') }));
}

/** Where a catalogued path lands: itself, or every target of the alias that claims it. */
function resolvedMenuPaths(menuPath: string): readonly string[] {
  const alias = SETTINGS_ROUTE_ALIASES.find((candidate) => candidate.from === menuPath);
  return alias ? aliasTargets(alias) : [menuPath];
}

/** Every catalogued menu path that resolves to no navigation entry, as a sentence naming its key. */
function staleMenuPaths(fold: CatalogueFold): string[] {
  const entryPaths = new Set([...settingsNavEntries, ...adminNavEntries].map((entry) => entry.path));
  const stale: string[] = [];
  for (const [key, menuPath] of fold.paths) {
    if (menuPath === null) continue;
    if (NON_ENTRY_SURFACES[key] === menuPath) continue;
    for (const target of resolvedMenuPaths(menuPath)) {
      if (!entryPaths.has(target)) stale.push(`stale menu_path: '${key}' -> '${menuPath}' resolves to '${target}', which no navigation entry has`);
    }
  }
  return stale;
}

/**
 * KEY TO PATH (review R1 B1). For every key a Settings or Administration entry
 * names, the key's catalogued `menu_path`, folded and resolved through the
 * aliases, must land on THAT entry's own path — not merely on some entry. A
 * key pointed at another entry's path (`settings.access-grants` at
 * `/settings/appearance`) is a menu path the navigation does not follow.
 */
function keyPathMismatches(fold: CatalogueFold): string[] {
  const mismatches: string[] = [];
  for (const entry of [...settingsNavEntries, ...adminNavEntries]) {
    if (entry.surfaceKey === null) continue;
    const menuPath = fold.paths.get(entry.surfaceKey);
    if (menuPath === undefined || menuPath === null) continue; // the registration test names these
    const targets = resolvedMenuPaths(menuPath);
    if (!targets.every((target) => target === entry.path)) {
      mismatches.push(`key-to-path: '${entry.surfaceKey}' -> '${menuPath}' resolves to '${targets.join("' | '")}', `
        + `but entry '${entry.id}' that names it is at '${entry.path}'`);
    }
  }
  return mismatches;
}

/**
 * CLAIM FROM THE KEY (review R2). Starting from the catalogue: every folded key
 * with a menu path, other than the two filtered non-entry rows, must be NAMED
 * by a Settings or Administration entry. Without this, a new key that no entry
 * names, pointed at an existing page, passes both checks above.
 */
function unclaimedKeys(fold: CatalogueFold): string[] {
  const named = new Set([...settingsNavEntries, ...adminNavEntries].map((entry) => entry.surfaceKey));
  const unclaimed: string[] = [];
  for (const [key, menuPath] of fold.paths) {
    if (menuPath === null || NON_ENTRY_SURFACES[key] === menuPath) continue;
    if (!named.has(key)) unclaimed.push(`unclaimed key: '${key}' -> '${menuPath}' is named by no navigation entry`);
  }
  return unclaimed;
}

describe('the navigation agrees with the ratified Access-surface catalogue, folded through every forward migration', () => {
  const seed = fs.readFileSync(CATALOGUE_SQL, 'utf8');
  const migrations = forwardMigrations();
  const fold = foldCatalogue(seed, migrations);
  const catalogue = fold.paths;

  test('the catalogue parsed and the ledger was read — a silent zero-row read would make every case below vacuous', () => {
    expect(catalogue.size).toBeGreaterThanOrEqual(13);
    // The seed is read (109 says /settings/appearance) AND the fold moved it:
    // card 94e78d19 (slice ADM-S3, design Q-B A) ships 205, whose guarded
    // update the fold must have applied. Repaired by name from the bare
    // "equals /settings/appearance" pin, which held only while no forward
    // migration moved the row.
    expect(insertedMenuPaths(sqlWithoutComments(seed)).get('settings.appearance')).toBe('/settings/appearance');
    expect(fold.folded).toContain('205_admin_area_menu_paths.sql');
    expect(catalogue.get('settings.appearance')).toBe('/admin/appearance');
    expect(catalogue.get('settings.webhooks')).toBeNull();
    expect(migrations.length).toBeGreaterThan(50);
    // 157's conflict-guarded insert really is read: the key arrives through the fold.
    expect(fold.folded).toContain('157_knowledge_shared_writers.sql');
    expect(catalogue.has('settings.shared-writers')).toBe(true);
    expect(catalogue.get('settings.shared-writers')).toBeNull();
  });

  test('no forward migration touches access_surfaces.menu_path outside the two admitted shapes', () => {
    expect(fold.refused).toEqual([]);
  });

  test('every catalogued menu path, resolved through the alias table, is a navigation entry', () => {
    expect(staleMenuPaths(fold)).toEqual([]);
  });

  test('every key a navigation entry names resolves to exactly that entry’s path', () => {
    expect(keyPathMismatches(fold)).toEqual([]);
    // Not vacuous: the keyed entries of both navigations are really compared.
    // Card 94e78d19 (slice ADM-S2): the three moved keyed pages are named by the
    // Administration navigation only now, so each key is counted once — and
    // every one of the five is named, by key, rather than counted.
    const keyed = [...settingsNavEntries, ...adminNavEntries].filter((entry) => entry.surfaceKey !== null);
    expect(keyed.length).toBeGreaterThanOrEqual(5);
    expect(keyed.map((entry) => entry.surfaceKey)).toEqual(expect.arrayContaining([
      'settings.preferences', 'settings.access-manager', 'settings.identities', 'settings.access-grants', 'settings.appearance',
    ]));
  });

  test('a key pointed at ANOTHER entry’s path is red, from the seed or from a guarded migration', () => {
    // Card 94e78d19 (slice ADM-S3): the synthetic ledgers here are the LIVE
    // ledger plus one probe, so each probe meets the catalogue as 205 left it
    // and guards on the value that now holds. (Folded from the seed alone, the
    // access-manager row would still name its old, aliased path.)
    const fromMigration = foldCatalogue(seed, [...migrations, {
      file: '999_synthetic.sql',
      sql: "UPDATE access_surfaces SET menu_path = '/admin/appearance' WHERE key = 'settings.access-grants' AND menu_path = '/admin/access' AND origin = 'core' AND retired_at IS NULL;",
    }]);
    // The path lands on SOME entry, so the claim check alone would pass it.
    expect(staleMenuPaths(fromMigration)).toEqual([]);
    expect(keyPathMismatches(fromMigration)).toEqual([
      "key-to-path: 'settings.access-grants' -> '/admin/appearance' resolves to '/admin/appearance', but entry 'access-grants' that names it is at '/admin/access'",
    ]);

    const editedSeed = seed.replace("'[]'::jsonb, '/settings/access', 'core')", "'[]'::jsonb, '/settings/appearance', 'core')");
    expect(editedSeed).not.toBe(seed);
    expect(keyPathMismatches(foldCatalogue(editedSeed, [])).join('\n'))
      .toContain("key-to-path: 'settings.access-grants' -> '/settings/appearance'");
  });

  test('every catalogued key with a menu path is named by a navigation entry', () => {
    expect(unclaimedKeys(fold)).toEqual([]);
  });

  test('a key no entry names is red, from the seed or from a conflict-guarded insert', () => {
    const row = "('settings.rev-unclaimed', 'Unclaimed', 'always-self', NULL, '{}', '{}', '[]'::jsonb, '/settings/appearance', 'core')";
    const fromInsert = foldCatalogue(seed, [...migrations, {
      file: '999_synthetic.sql',
      sql: `INSERT INTO access_surfaces (key, label, governance, locked_reference, read_families, write_families, excluded_families, menu_path, origin) VALUES ${row} ON CONFLICT (key) DO NOTHING;`,
    }]);
    // It lands on an existing page, so neither of the other two checks sees it.
    expect(staleMenuPaths(fromInsert)).toEqual([]);
    expect(keyPathMismatches(fromInsert)).toEqual([]);
    expect(unclaimedKeys(fromInsert)).toEqual(["unclaimed key: 'settings.rev-unclaimed' -> '/settings/appearance' is named by no navigation entry"]);

    const editedSeed = seed.replace("'[]'::jsonb, '/settings/access', 'core'),", `'[]'::jsonb, '/settings/access', 'core'),\n    ${row},`);
    expect(editedSeed).not.toBe(seed);
    expect(unclaimedKeys(foldCatalogue(editedSeed, []))).toEqual(["unclaimed key: 'settings.rev-unclaimed' -> '/settings/appearance' is named by no navigation entry"]);
  });

  test('the rows that name no navigation entry are filtered by name and still say what they said', () => {
    for (const [key, menuPath] of Object.entries(NON_ENTRY_SURFACES)) expect(catalogue.get(key)).toBe(menuPath);
  });

  test('every surface key a navigation entry names is a registered surface with a menu path', () => {
    for (const entry of [...settingsNavEntries, ...adminNavEntries]) {
      if (entry.surfaceKey === null) continue;
      expect(catalogue.has(entry.surfaceKey), `entry '${entry.id}' names unregistered surface '${entry.surfaceKey}'`).toBe(true);
      expect(catalogue.get(entry.surfaceKey), `'${entry.surfaceKey}' has no menu_path, so it is not a navigable surface`).not.toBeNull();
    }
  });

  /**
   * MIGRATION 205 (card 94e78d19, slice ADM-S3; design 6.1 and 6.2 under Q-B
   * A). After the fold, every moved key's catalogued path IS its entry's
   * path — no alias in between — and the Access manager key names Agents and
   * warrants, whose label 205 writes too. The label is guarded on its own
   * column, so it is read from 205's own label statement, in the guarded shape.
   */
  test('after 205 every moved key is catalogued at its entry’s own path, and the access-manager label is the entry’s', () => {
    const entryPath = (key: string) => [...settingsNavEntries, ...adminNavEntries].find((entry) => entry.surfaceKey === key)?.path;
    for (const [key, menuPath] of [
      ['settings.access-grants', '/admin/access'],
      ['settings.identities', '/admin/identities'],
      ['settings.appearance', '/admin/appearance'],
      ['settings.access-manager', '/settings/agents'],
    ] as const) {
      expect(catalogue.get(key), key).toBe(menuPath);
      expect(entryPath(key), key).toBe(menuPath);
    }
    const file = migrations.find((migration) => migration.file === '205_admin_area_menu_paths.sql')!;
    const labels = sqlWithoutComments(file.sql).split(';').map((raw) => raw.trim().replace(/\s+/g, ' '))
      .map((statement) => statement.match(/^UPDATE access_surfaces SET label = '([^']*)' WHERE key = '([^']+)' AND label = '([^']*)' AND origin = 'core' AND retired_at IS NULL$/i))
      .filter((match): match is RegExpMatchArray => match !== null);
    expect(labels.map(([, next, key, old]) => [key, old, next])).toEqual([['settings.access-manager', 'Access manager', 'Agents and warrants']]);
    expect(settingsNavEntries.find((entry) => entry.surfaceKey === 'settings.access-manager')?.label).toBe('Agents and warrants');
  });

  test('Preferences is one instance of the rule: its catalogued /preferences resolves through the alias', () => {
    expect(catalogue.get('settings.preferences')).toBe('/preferences');
    expect(resolvedMenuPaths('/preferences')).toEqual(['/settings/preferences']);
  });

  /**
   * THE ORACLE IS NOT VACUOUS. A guarded update moves a path (and an alias
   * then makes it resolve), an unguarded one is refused by name, a guard on a
   * value that no longer holds changes nothing, and a stale path is named by
   * its key. Synthetic ledgers, so the live ledger stays as it is.
   */
  test('the fold follows a guarded update and refuses every other shape, by name', () => {
    const moved = foldCatalogue(seed, [...migrations, {
      file: '999_synthetic.sql',
      sql: "UPDATE access_surfaces SET menu_path = '/settings/nowhere' WHERE key = 'settings.appearance' AND menu_path = '/admin/appearance' AND origin = 'core' AND retired_at IS NULL;",
    }]);
    expect(moved.paths.get('settings.appearance')).toBe('/settings/nowhere');
    expect(staleMenuPaths(moved)).toEqual([
      "stale menu_path: 'settings.appearance' -> '/settings/nowhere' resolves to '/settings/nowhere', which no navigation entry has",
    ]);

    const noOp = foldCatalogue(seed, [...migrations, {
      file: '999_synthetic.sql',
      sql: "UPDATE access_surfaces SET menu_path = '/settings/nowhere' WHERE key = 'settings.appearance' AND menu_path = '/settings/edited' AND origin = 'core' AND retired_at IS NULL;",
    }]);
    expect(noOp.paths.get('settings.appearance')).toBe('/admin/appearance');

    const unguarded = foldCatalogue(seed, [...migrations, {
      file: '998_unguarded.sql',
      sql: "UPDATE access_surfaces SET menu_path = '/settings/x' WHERE key = 'settings.appearance';",
    }]);
    expect(unguarded.refused).toHaveLength(1);
    expect(unguarded.refused[0]).toContain('998_unguarded.sql: an unguarded statement touches access_surfaces.menu_path');
  });
});

describe('the information architecture is well formed', () => {
  test('every entry sits in a declared group', () => {
    const groups = new Set(settingsNavGroups.map((group) => group.id));
    for (const entry of settingsNavEntries) expect(groups.has(entry.group)).toBe(true);
  });

  test('every declared group has at least one entry', () => {
    for (const group of settingsNavGroups) {
      expect(
        settingsNavEntries.some((entry) => entry.group === group.id),
        `group '${group.id}' has no entries`,
      ).toBe(true);
    }
  });

  test('ids, paths and labels are each unique', () => {
    for (const field of ['id', 'path', 'label'] as const) {
      const values = settingsNavEntries.map((entry) => entry[field]);
      expect(new Set(values).size, `duplicate ${field}`).toBe(values.length);
    }
  });

  test('every entry is under the /settings prefix — the shell owns its own space', () => {
    for (const entry of settingsNavEntries) expect(entry.path.startsWith('/settings/')).toBe(true);
  });
});

/**
 * THE ADMINISTRATION SHELL (card 5f1e5cdb, slice ADM-S1; design sections 3.1
 * and 6.4 item 3): exactly one literal `/admin` route, every child generated
 * and guarded, and an in-shell catch-all so a made-up `/admin/x` is concealed
 * by the shell rather than by luck.
 */
describe('the router mounts one Administration shell, generated', () => {
  const ADMIN_OPEN = '<Route path="/admin" element={<AdminShell />}>';

  function adminShellBody(): string {
    const start = appSource.indexOf(ADMIN_OPEN);
    expect(start, 'App.tsx must mount one /admin shell route').toBeGreaterThan(-1);
    const end = appSource.indexOf('\n      </Route>', start);
    expect(end, 'the /admin route must be closed at its own indent').toBeGreaterThan(start);
    return appSource.slice(start + ADMIN_OPEN.length, end);
  }

  test('exactly one literal route claims the /admin space, anywhere in App.tsx', () => {
    // Every quoting a JSX path can take: "…", {'…'}, {"…"} and {`…`} (a
    // template's `${…}` ends the brace capture early, which still leaves the
    // prefix to compare). The quotes and braces are stripped before comparing.
    const claims = [...appSource.matchAll(/<Route\s[^>]*?path=(?:"([^"]*)"|\{([^}]*)\})/g)]
      .map((match) => (match[1] ?? match[2]).trim().replace(/^['"`]|['"`]$/g, ''));
    expect(claims.length).toBeGreaterThan(5);
    const adminClaims = claims.filter((claim) => claim.toLowerCase() === '/admin' || claim.toLowerCase().startsWith('/admin/'));
    expect(adminClaims, 'exactly one literal route may claim /admin').toEqual(['/admin']);
    // Said a second way, in raw text, for any quote character.
    expect([...appSource.matchAll(/path=\{?\s*["'`](\/admin[^"'`]*)/gi)].map((m) => m[1]),
      'exactly one literal route may claim /admin (raw text)').toEqual(['/admin']);
  });

  test('inside the shell: the overview index, the generator and the concealing catch-all, nothing typed', () => {
    const body = adminShellBody();
    expect(body).toContain('<Route index element={<AdminOverview />} />');
    expect(body).toContain('{adminChildRoutes((entry) => ADMIN_PAGES[entry.id])}');
    expect(body).toContain('<Route path="*" element={<AdminUnavailable />} />');
    const literalRoutes = [...body.matchAll(/<Route\s+([a-zA-Z]+)(?:="([^"]*)")?/g)].map((m) => `${m[1]}${m[2] ? `=${m[2]}` : ''}`);
    expect(literalRoutes).toEqual(['index', 'path=*']);
    expect(appSource).toContain('const ADMIN_PAGES: Record<AdminPageId, ReactNode> = {');
  });

  test('every generated admin child is the admin guard for its own entry, under the shell', () => {
    const routes = adminChildRoutes(() => null);
    // Not vacuous: slice ADM-S1 mounts Groups and Directory here.
    expect(routes.length).toBeGreaterThanOrEqual(2);
    expect(routes.map((route) => route.key)).toEqual([...ADMIN_PAGE_IDS]);
    for (const [index, entry] of adminShellEntries().entries()) {
      const props = routes[index].props as { path: string; element: { type: unknown; props: { entry: { id: string } } } };
      expect(props.element.type === AdminEntryGuard, `unguarded admin child: ${entry.path} is mounted without AdminEntryGuard`).toBe(true);
      expect(props.element.props.entry.id).toBe(entry.id);
      expect(`${ADMIN_SHELL_PATH}/${props.path}`).toBe(entry.path);
    }
  });

  test('the wrapper is the admin guard even for an entry no slice has moved yet (not vacuous while the list is empty)', () => {
    const synthetic = { ...adminNavEntries[0], path: `${ADMIN_SHELL_PATH}/synthetic` };
    const [route] = adminChildRoutes(() => null, [synthetic]);
    const props = route.props as { path: string; element: { type: unknown; props: { entry: unknown } } };
    expect(props.path).toBe('synthetic');
    expect(props.element.type).toBe(AdminEntryGuard);
    expect(props.element.props.entry).toBe(synthetic);
  });

  test('the in-shell catch-all is the concealment component, not a page', () => {
    expect(typeof AdminUnavailable).toBe('function');
  });
});
