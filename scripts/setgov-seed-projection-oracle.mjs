/**
 * setgov-seed-projection-oracle — pure + disposable-DB oracle for SETGOV 6cd12685.
 *
 * Measures the EXECUTED seeded projection (`access_surfaces`, `access_bundles`,
 * `access_bundle_members`, `access_profiles`, `access_profile_versions`,
 * `access_profile_rules`, `access_profile_assignments`, `grants`) rather than
 * regex-parsing migration 109's SQL text (`accessSurfaces.test.ts` F2).
 *
 * Zero production imports required for pure oracle calls; `querySeededProjectionState`
 * takes any `pg` queryable (`Client` / `Pool` / `PoolClient`).
 */
import {
  ADMINISTRATIVE_MEMBER_KEYS,
  AUTHORITY_MUTATION_SURFACE_KEYS,
} from './setgov-drill-oracles.mjs';

export const EXPECTED_PERSONAL_MEMBERS = Object.freeze([
  'settings.about',
  'settings.access-manager',
  'settings.preferences',
  'settings.shell',
]);

export const EXPECTED_OPERATIONAL_MEMBERS = Object.freeze([]);

export const EXPECTED_ADMINISTRATIVE_MEMBERS = Object.freeze([
  ...ADMINISTRATIVE_MEMBER_KEYS,
].sort());

export const EXPECTED_BUNDLE_KEYS = Object.freeze([
  'administrative',
  'operational',
  'personal',
]);

export const EXPECTED_BUNDLE_PROFILES = Object.freeze([
  'access-bundle:administrative:configure',
  'access-bundle:administrative:use',
  'access-bundle:operational:configure',
  'access-bundle:operational:use',
  'access-bundle:personal:configure',
  'access-bundle:personal:use',
]);

const sorted = (arr) => [...new Set((arr ?? []).map(String))].sort();

/**
 * Pure verdict over observed database state.
 * Fails closed on empty/vacuous state, withheld surfaces entering ANY bundle or
 * authority rule/grant, or any drift in predefined bundle projections.
 */
export function seededProjectionMatchesContract({
  surfaceRows,
  bundleRows,
  memberRows,
  profileRuleRows,
  allSurfaceProfileRules,
  assignmentRows,
  surfaceGrantRows,
}, options = {}) {
  const allowAssignments = options.allowAssignments === true;
  const allowSurfaceGrants = options.allowSurfaceGrants === true;
  const problems = [];
  const surfaces = surfaceRows ?? [];
  if (surfaces.length === 0) {
    return {
      ok: false,
      problems: ['catalogue is empty: access_surfaces returned 0 rows (vacuous pass refused)'],
      reason: 'catalogue is empty: access_surfaces returned 0 rows (vacuous pass refused)',
    };
  }

  const liveSurfaces = surfaces.filter((s) => !s.retired_at);
  const byKey = new Map(liveSurfaces.map((s) => [String(s.key), s]));
  const byId = new Map(surfaces.map((s) => [String(s.id), s]));

  // 1. Withheld authority-mutation surfaces (#15, #17, #18) must exist live as governable.
  for (const key of AUTHORITY_MUTATION_SURFACE_KEYS) {
    const row = byKey.get(key);
    if (!row) {
      problems.push(`withheld surface '${key}' is absent or retired in access_surfaces`);
    } else if (String(row.governance) !== 'governable') {
      problems.push(`withheld surface '${key}' has governance='${row.governance}', expected 'governable'`);
    }
  }

  // 2. All 3 predefined Access bundles must exist.
  const predefinedBundles = sorted((bundleRows ?? []).filter((b) => b.predefined === true).map((b) => b.key));
  if (JSON.stringify(predefinedBundles) !== JSON.stringify(EXPECTED_BUNDLE_KEYS)) {
    problems.push(`predefined access_bundles are [${predefinedBundles.join(', ')}], expected [${EXPECTED_BUNDLE_KEYS.join(', ')}]`);
  }

  // 3. Membership checks across ALL bundles (no withheld surface in any bundle, exact sets for predefined).
  const membersByBundle = new Map();
  for (const row of memberRows ?? []) {
    const bKey = String(row.bundleKey ?? row.bundle_key ?? '');
    const sKey = String(row.surfaceKey ?? row.surface_key ?? '');
    if (AUTHORITY_MUTATION_SURFACE_KEYS.includes(sKey)) {
      problems.push(`withheld authority-mutation surface '${sKey}' is a member of bundle '${bKey}' in access_bundle_members`);
    }
    if (!membersByBundle.has(bKey)) membersByBundle.set(bKey, []);
    membersByBundle.get(bKey).push(sKey);
  }

  const expectedMembership = {
    personal: EXPECTED_PERSONAL_MEMBERS,
    operational: EXPECTED_OPERATIONAL_MEMBERS,
    administrative: EXPECTED_ADMINISTRATIVE_MEMBERS,
  };
  for (const [bKey, want] of Object.entries(expectedMembership)) {
    const got = sorted(membersByBundle.get(bKey) ?? []);
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      problems.push(`bundle '${bKey}' access_bundle_members = [${got.join(', ')}], expected [${want.join(', ')}]`);
    }
  }

  // 4. Projected profile rules (`access-bundle:<key>:<level>`) across ALL versions (published & unpublished).
  const profilesSeen = new Map();
  for (const row of profileRuleRows ?? []) {
    const pName = String(row.profile_name ?? row.profileName ?? '');
    if (!profilesSeen.has(pName)) profilesSeen.set(pName, []);
    profilesSeen.get(pName).push(row);
  }

  for (const pName of EXPECTED_BUNDLE_PROFILES) {
    const entries = profilesSeen.get(pName);
    if (!entries || entries.length === 0) {
      problems.push(`seeded profile '${pName}' is missing from access_profiles`);
      continue;
    }
    const hasPublished = entries.some((e) => e.published_version_id !== null && e.published_version_id !== undefined);
    if (!hasPublished) {
      problems.push(`seeded profile '${pName}' has NULL published_version_id`);
    }

    const ruleRows = entries.filter((e) => e.rule_id !== null && e.rule_id !== undefined);
    const isAdmin = pName.startsWith('access-bundle:administrative:');
    if (!isAdmin) {
      if (ruleRows.length > 0) {
        problems.push(`seeded profile '${pName}' must project 0 rules, observed ${ruleRows.length}`);
      }
      continue;
    }

    const wantVerbs = pName.endsWith(':use') ? ['read'] : ['read', 'write'];
    const unpublishedRules = ruleRows.filter((e) => e.is_published !== true);
    if (unpublishedRules.length > 0) {
      problems.push(`seeded profile '${pName}' has ${unpublishedRules.length} rule(s) on unpublished version(s)`);
    }
    const pubRules = ruleRows.filter((e) => e.is_published === true);
    if (pubRules.length !== 1) {
      problems.push(`seeded profile '${pName}' has ${pubRules.length} published rule(s), expected exactly 1`);
      continue;
    }
    const rule = pubRules[0];
    if (String(rule.resource_type) !== 'surface') {
      problems.push(`seeded profile '${pName}' rule resource_type='${rule.resource_type}', expected 'surface'`);
    }
    if (String(rule.selector_form) !== 'exact') {
      problems.push(`seeded profile '${pName}' rule selector_form='${rule.selector_form}', expected 'exact'`);
    }
    const gotVerbs = sorted(rule.verbs);
    if (JSON.stringify(gotVerbs) !== JSON.stringify(wantVerbs)) {
      problems.push(`seeded profile '${pName}' verbs=[${gotVerbs.join(', ')}], expected [${wantVerbs.join(', ')}]`);
    }
    const rawIds = (rule.selector_ids ?? []).map(String);
    const missingIds = rawIds.filter((id) => !byId.has(id));
    if (missingIds.length > 0) {
      problems.push(`seeded profile '${pName}' references unknown surface UUID(s): ${missingIds.join(', ')}`);
    }
    const resolvedKeys = sorted(rawIds.map((id) => byId.get(id)?.key).filter(Boolean));
    const withheldHits = resolvedKeys.filter((k) => AUTHORITY_MUTATION_SURFACE_KEYS.includes(k));
    if (withheldHits.length > 0) {
      problems.push(`withheld authority-mutation surface(s) [${withheldHits.join(', ')}] projected into '${pName}' access_profile_rules.selector_ids`);
    }
    if (JSON.stringify(resolvedKeys) !== JSON.stringify(EXPECTED_ADMINISTRATIVE_MEMBERS)) {
      problems.push(`seeded profile '${pName}' projected surfaces = [${resolvedKeys.join(', ')}], expected [${EXPECTED_ADMINISTRATIVE_MEMBERS.join(', ')}]`);
    }
  }

  // 5. Catch ANY non-bundle surface rule (or wildcard/all-of-type rule) seeded in access_profile_rules.
  for (const r of allSurfaceProfileRules ?? []) {
    const pName = String(r.profile_name ?? r.profileName ?? '');
    if (String(r.selector_form) !== 'exact') {
      problems.push(`seeded surface rule on profile '${pName}' uses non-exact selector_form='${r.selector_form}'`);
    }
    const keys = (r.selector_ids ?? []).map((id) => byId.get(String(id))?.key).filter(Boolean);
    const withheld = keys.filter((k) => AUTHORITY_MUTATION_SURFACE_KEYS.includes(k));
    if (withheld.length > 0 && !EXPECTED_BUNDLE_PROFILES.includes(pName)) {
      problems.push(`profile '${pName}' references withheld surface(s) [${withheld.join(', ')}]`);
    }
    if (!EXPECTED_BUNDLE_PROFILES.includes(pName)) {
      problems.push(`unexpected non-bundle surface access_profile_rules row seeded on profile '${pName}'`);
    }
  }

  // 6. Zero seeded runtime authority rows (`access_profile_assignments` and surface `grants`).
  if (!allowAssignments && (assignmentRows ?? []).length > 0) {
    problems.push(`expected 0 seeded access_profile_assignments, observed ${(assignmentRows ?? []).length}`);
  }
  if (!allowSurfaceGrants && (surfaceGrantRows ?? []).length > 0) {
    problems.push(`expected 0 seeded grants with resource_type='surface', observed ${(surfaceGrantRows ?? []).length}`);
  }

  const ok = problems.length === 0;
  return {
    ok,
    problems,
    reason: ok
      ? `executed PG projection matches contract: ${liveSurfaces.length} live surfaces, 3 predefined bundles, 6 published bundle profiles, Administrative exact=[${EXPECTED_ADMINISTRATIVE_MEMBERS.join(', ')}], 0 withheld surfaces in membership/rules/grants, 0 seeded assignments`
      : problems.join(' | '),
  };
}

/**
 * Query all projection & authority tables from a real migrated PostgreSQL database.
 */
export async function querySeededProjectionState(queryable) {
  const surfacesRes = await queryable.query(
    `SELECT id::text AS id, key, label, governance, origin, menu_path, retired_at
       FROM access_surfaces
      ORDER BY key`,
  );
  const bundlesRes = await queryable.query(
    `SELECT id::text AS id, key, label, predefined,
            use_profile_id::text AS use_profile_id,
            configure_profile_id::text AS configure_profile_id
       FROM access_bundles
      ORDER BY key`,
  );
  const membersRes = await queryable.query(
    `SELECT b.key AS bundle_key, s.key AS surface_key
       FROM access_bundle_members m
       JOIN access_bundles b ON b.id = m.bundle_id
       JOIN access_surfaces s ON s.id = m.surface_id
      ORDER BY b.key, s.key`,
  );
  const profileRulesRes = await queryable.query(
    `SELECT p.id::text AS profile_id, p.name AS profile_name,
            p.published_version_id::text AS published_version_id,
            v.id::text AS version_id,
            (p.published_version_id = v.id) AS is_published,
            r.id::text AS rule_id, r.resource_type, r.selector_form,
            COALESCE(ARRAY(SELECT x::text FROM unnest(r.selector_ids) AS x), '{}') AS selector_ids,
            r.verbs
       FROM access_profiles p
       LEFT JOIN access_profile_versions v ON v.profile_id = p.id
       LEFT JOIN access_profile_rules r ON r.version_id = v.id
      WHERE p.name LIKE 'access-bundle:%'
      ORDER BY p.name, v.version_number NULLS FIRST, r.id NULLS FIRST`,
  );
  const allSurfaceRulesRes = await queryable.query(
    `SELECT p.name AS profile_name, r.id::text AS rule_id, r.selector_form,
            COALESCE(ARRAY(SELECT x::text FROM unnest(r.selector_ids) AS x), '{}') AS selector_ids,
            r.verbs
       FROM access_profile_rules r
       JOIN access_profile_versions v ON v.id = r.version_id
       JOIN access_profiles p ON p.id = v.profile_id
      WHERE r.resource_type = 'surface'
      ORDER BY p.name, r.id`,
  );
  const assignmentsRes = await queryable.query(
    `SELECT id::text AS id, profile_id::text AS profile_id, assignee_type, assignee_id::text AS assignee_id
       FROM access_profile_assignments`,
  );
  const surfaceGrantsRes = await queryable.query(
    `SELECT id::text AS id, grantee_type, grantee_id::text AS grantee_id,
            resource_id::text AS resource_id, verb
       FROM grants
      WHERE resource_type = 'surface'`,
  );

  return {
    surfaceRows: surfacesRes.rows,
    bundleRows: bundlesRes.rows,
    memberRows: membersRes.rows,
    profileRuleRows: profileRulesRes.rows,
    allSurfaceProfileRules: allSurfaceRulesRes.rows,
    assignmentRows: assignmentsRes.rows,
    surfaceGrantRows: surfaceGrantsRes.rows,
  };
}

// Optional CLI mode (`--check-stdin`) so CommonJS Jest live suites can invoke the
// single pure oracle without duplicating contract logic across ESM/CJS boundaries.
import { readFileSync as _readFileSync } from 'node:fs';
import { pathToFileURL as _pathToFileURL } from 'node:url';
import path from 'node:path';

if (process.argv[1] && _pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes('--check-stdin')) {
    const payload = JSON.parse(_readFileSync(0, 'utf8'));
    const verdict = seededProjectionMatchesContract(payload.state ?? payload, payload.options ?? {});
    process.stdout.write(JSON.stringify(verdict));
  }
}
