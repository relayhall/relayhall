import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPECTED_ADMINISTRATIVE_MEMBERS,
  EXPECTED_PERSONAL_MEMBERS,
  seededProjectionMatchesContract,
} from './setgov-seed-projection-oracle.mjs';

function makeGoodState() {
  const keys = [
    ...EXPECTED_PERSONAL_MEMBERS,
    ...EXPECTED_ADMINISTRATIVE_MEMBERS,
    'settings.access-grants',
    'settings.identities',
    'settings.access-profiles-groups',
    'settings.identity-providers',
    'settings.notification-endpoints',
    'settings.shared-writers',
  ];
  const idFor = (k) => `00000000-0000-4000-8000-${String(keys.indexOf(k) + 1).padStart(12, '0')}`;
  const surfaceRows = keys.map((key) => ({
    id: idFor(key),
    key,
    governance: ['settings.identity-providers', 'settings.notification-endpoints'].includes(key)
      ? 'locked'
      : [...EXPECTED_PERSONAL_MEMBERS, 'settings.shared-writers'].includes(key)
        ? 'always-self'
        : 'governable',
    retired_at: null,
  }));
  const bundleRows = [
    { key: 'personal', predefined: true },
    { key: 'operational', predefined: true },
    { key: 'administrative', predefined: true },
  ];
  const memberRows = [
    ...EXPECTED_PERSONAL_MEMBERS.map((surfaceKey) => ({ bundleKey: 'personal', surfaceKey })),
    ...EXPECTED_ADMINISTRATIVE_MEMBERS.map((surfaceKey) => ({ bundleKey: 'administrative', surfaceKey })),
  ];
  const adminIds = EXPECTED_ADMINISTRATIVE_MEMBERS.map(idFor);
  const profileRuleRows = [
    { profile_name: 'access-bundle:personal:use', published_version_id: 'v1', is_published: true, rule_id: null },
    { profile_name: 'access-bundle:personal:configure', published_version_id: 'v2', is_published: true, rule_id: null },
    { profile_name: 'access-bundle:operational:use', published_version_id: 'v3', is_published: true, rule_id: null },
    { profile_name: 'access-bundle:operational:configure', published_version_id: 'v4', is_published: true, rule_id: null },
    {
      profile_name: 'access-bundle:administrative:use',
      published_version_id: 'v5',
      is_published: true,
      rule_id: 'r1',
      resource_type: 'surface',
      selector_form: 'exact',
      selector_ids: adminIds,
      verbs: ['read'],
    },
    {
      profile_name: 'access-bundle:administrative:configure',
      published_version_id: 'v6',
      is_published: true,
      rule_id: 'r2',
      resource_type: 'surface',
      selector_form: 'exact',
      selector_ids: adminIds,
      verbs: ['read', 'write'],
    },
  ];
  const allSurfaceProfileRules = [
    { profile_name: 'access-bundle:administrative:use', rule_id: 'r1', selector_form: 'exact', selector_ids: adminIds, verbs: ['read'] },
    { profile_name: 'access-bundle:administrative:configure', rule_id: 'r2', selector_form: 'exact', selector_ids: adminIds, verbs: ['read', 'write'] },
  ];
  return {
    idFor,
    state: {
      surfaceRows,
      bundleRows,
      memberRows,
      profileRuleRows,
      allSurfaceProfileRules,
      assignmentRows: [],
      surfaceGrantRows: [],
    },
  };
}

test('6cd12685 baseline: ratified executed projection passes', () => {
  const { state } = makeGoodState();
  const verdict = seededProjectionMatchesContract(state);
  assert.equal(verdict.ok, true, verdict.reason);
});

test('6cd12685 RED (71108f97 IS FALSE inversion): access_bundle_members intact, selector_ids inverted to #15/#17/#18', () => {
  const { idFor, state } = makeGoodState();
  const invertedIds = ['settings.access-grants', 'settings.identities', 'settings.access-profiles-groups'].map(idFor);
  state.profileRuleRows = state.profileRuleRows.map((r) =>
    r.profile_name.startsWith('access-bundle:administrative:') ? { ...r, selector_ids: invertedIds } : r,
  );
  const verdict = seededProjectionMatchesContract(state);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /settings\.access-grants/);
  assert.match(verdict.reason, /access_profile_rules\.selector_ids/);
});

test('6cd12685 RED: withheld surface bundled into access_bundle_members + projection fails', () => {
  const { idFor, state } = makeGoodState();
  state.memberRows.push({ bundleKey: 'administrative', surfaceKey: 'settings.access-grants' });
  const widened = [...EXPECTED_ADMINISTRATIVE_MEMBERS, 'settings.access-grants'].map(idFor);
  state.profileRuleRows = state.profileRuleRows.map((r) =>
    r.profile_name.startsWith('access-bundle:administrative:') ? { ...r, selector_ids: widened } : r,
  );
  const verdict = seededProjectionMatchesContract(state);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /access_bundle_members/);
});

test('6cd12685 RED: wildcard all-of-type rule or surface grant bypass fails', () => {
  const { state } = makeGoodState();
  state.allSurfaceProfileRules.push({
    profile_name: 'custom-profile',
    rule_id: 'r9',
    selector_form: 'all-of-type',
    selector_ids: [],
    verbs: ['read', 'write'],
  });
  state.surfaceGrantRows.push({ id: 'g1', grantee_type: 'group', grantee_id: 'grp1', resource_id: null, verb: 'write' });
  const verdict = seededProjectionMatchesContract(state);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /all-of-type/);
  assert.match(verdict.reason, /grants/);
});

test('6cd12685 RED: non-empty personal projection or seeded assignment fails', () => {
  const { idFor, state } = makeGoodState();
  state.profileRuleRows = state.profileRuleRows.map((r) =>
    r.profile_name === 'access-bundle:personal:use'
      ? { ...r, rule_id: 'r-extra', resource_type: 'surface', selector_form: 'exact', selector_ids: [idFor('settings.about')], verbs: ['read'] }
      : r,
  );
  state.assignmentRows.push({ id: 'a1', profile_id: 'p1', assignee_type: 'group', assignee_id: 'g1' });
  const verdict = seededProjectionMatchesContract(state);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /access-bundle:personal:use/);
  assert.match(verdict.reason, /access_profile_assignments/);
});

test('6cd12685 VACUITY: empty access_surfaces refuses', () => {
  const { state } = makeGoodState();
  state.surfaceRows = [];
  const verdict = seededProjectionMatchesContract(state);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /vacuous pass refused/);
});

test('6cd12685 OPTION: allowAssignments preserves withheld-surface and grant checks', () => {
  const { idFor, state } = makeGoodState();
  state.assignmentRows.push({ id: 'a1', profile_id: 'p1', assignee_type: 'group', assignee_id: 'g1' });
  assert.equal(seededProjectionMatchesContract(state, { allowAssignments: true }).ok, true);
  state.profileRuleRows = state.profileRuleRows.map((r) =>
    r.profile_name.startsWith('access-bundle:administrative:')
      ? { ...r, selector_ids: ['settings.access-grants'].map(idFor) }
      : r,
  );
  const red = seededProjectionMatchesContract(state, { allowAssignments: true });
  assert.equal(red.ok, false);
  assert.match(red.reason, /settings\.access-grants/);
});
