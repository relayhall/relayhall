/**
 * Repository map, slice RM-1 (repository map design, owner ruling E538): the
 * pure halves, with no database.
 *
 *   (X) the exporter's repository section (section 4.3): the shared schema
 *       fixture is honoured element by element; per-record isolation; filter,
 *       never fail; its own grant and byte budgets with the deterministic
 *       omission order; the maximum-size snapshot of the fixture; no section
 *       at all when nothing is exported (byte-identical payload).
 *   (S) shapes: URL host/port/scheme matching, prefixes, the ceiling, the
 *       attach target, the field checks.
 *   (Z) the scope map ceilings of the `/knowledge-repositories` family and
 *       the change-target vocabulary.
 * The live half (records, attach, change requests, concealment, audit and the
 * exporter over stored rows) is knowledgeRepositoriesLive.test.ts.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  EXPORTED, LIFECYCLE_REPOSITORY_BYTE_BUDGET, LIFECYCLE_REPOSITORY_GRANT_CAP_DEFAULT, OMITTED, buildRepositorySection,
  lifecycleRepositoryGrantCap, validateRepositoryElement, type RepositoryExportRows,
} from '../services/KnowledgeRepositoryExport';
import {
  ceilingAdmits, checkedBranch, checkedIntervalHours, checkedQuietWindow, hostAdmits, parseAttachTarget, parseGitUrl, prefixAdmits,
  KnowledgeRepositoryError, canonicalGitLocation, checkedBranchMode, checkedBranchPair, checkedExtraBranches, checkedReleaseGlobs,
  checkedMaxTrackedBranches, releaseGlobAdmitted, syncView,
} from '../services/KnowledgeRepositoryService';
import { splitCodemapSources, KNOWLEDGE_CODEMAP_CATEGORY } from '../services/KnowledgeFanoutExecutor';
import { createLifecyclePayload, parseLifecycleJson, withRepositorySection, type LifecycleExportConfig } from '../services/KnowledgeLifecycleExporter';
import { requiredScopeFor, ALL_SCOPES, MINTABLE_SCOPES } from '../utils/scopeMap';
import { scopesForRole } from '../utils/identityScopes';
import { BUILT_TARGET_TYPES, CHANGE_TARGET_TYPES, KNOWLEDGE_REPOSITORY_TARGET_TYPES, changeDecidersRule } from '../utils/changeTargets';

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'docs', 'contracts', 'knowledge-v2', 'lifecycle-repositories-v1.json'), 'utf8'));

/** A deterministic UUID from a label (the fixture's idScheme). */
function uuidOf(label: string): string {
  const h = crypto.createHash('sha256').update(label).digest('hex').split('');
  h[12] = '4';
  h[16] = '8';
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

const SOURCE = uuidOf('service:0');
const REVISION = uuidOf('revision:0');
function config(accountIds: string[]): LifecycleExportConfig {
  return {
    enabled: true, sourceId: SOURCE, sourceConfigVersion: 'rm1-v1', expectedServiceRevision: REVISION, issuer: 'relayhall-core',
    actorRef: 'rm1', accountIds, projectIds: [], projectGrants: [], personalConsents: [], keyRef: 'file:/nonexistent', kid: 'rm1',
    outputPath: '/nonexistent/out', generationPath: '/nonexistent/gen',
  };
}
function baseRows(accounts: Array<{ id: string; label: string }>, groupIds: string[]) {
  return {
    source: {
      id: SOURCE, slug: 'rm1-source', status: 'published', retired_at: null, revision: REVISION,
      knowledge_query_endpoint: 'https://source.invalid/knowledge/search', knowledge_claims_mode: 'asserted', knowledge_subject_mode: 'direct',
      knowledge_relevant_groups: groupIds, descriptor: { knowledgeSource: { protocol_version: 2, compartment_mode: 'dynamic-opaque', contentKinds: ['docs'], categories: ['x:y'], compartments: [] } },
    },
    accounts: accounts.map((a) => ({ id: a.id, display_name: a.label, handle: a.label, status: 'active', kind: 'human' })),
    projects: [], groups: groupIds.map((id) => ({ id })),
  };
}

const HOST = { id: uuidOf('host:0'), host: 'forge.example.org', port: null, schemes: ['https', 'ssh'], ssh_host_key: null, allow_private_address: false, require_credential: false };
const CREDENTIAL = { name: 'forge/example-ro', host_id: HOST.id, allowed_url_prefixes: ['https://forge.example.org/team/'], audience_ceiling_groups: [] as string[], audience_ceiling_projects: [] as string[] };
const G1 = uuidOf('group:1');
const G2 = uuidOf('group:2');
const P1 = uuidOf('project:1');
const U1 = uuidOf('account:1');
const U2 = uuidOf('account:2');

function record(index: number, extra: Partial<RepositoryExportRows['repositories'][number]> = {}) {
  return {
    id: uuidOf(`repository:${index}`), display_name: `Repository ${index}`, url: `https://forge.example.org/team/r${index}.git`,
    branch: null, interval_hours: 24, quiet_window: null, credential_ref: null, enabled: true, state: 'active',
    // CodeMap v2 RM-1b (migration 202): every stored row carries the binding and the branch policy.
    owner_principal_id: U1, registrant: U1, project_id: null, branch_mode: 'auto', extra_branches: [] as string[], release_globs: [] as string[],
    max_tracked_branches: 3, ...extra,
  };
}
function attachment(repository: number, type: 'group' | 'project', target: string, minute: number) {
  return { id: uuidOf(`attachment:${repository}:${type}:${target}`), repository_id: uuidOf(`repository:${repository}`), target_type: type, target_id: target,
    attached_at: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString() };
}
function rows(input: Partial<RepositoryExportRows>): RepositoryExportRows {
  return { repositories: [], attachments: [], projectGrants: [], projectIds: [P1], groupIds: [G1, G2], hosts: [HOST], credentials: [CREDENTIAL], ...input };
}
const EXPORTED_SET = { accountIds: new Set([U1, U2]), groupIds: new Set([G1]) };

// ═══════════════════════════ (X) the section ═══════════════════════════

describe('(X) the repository section of the lifecycle snapshot (design section 4.3)', () => {
  const base = FIXTURE.valid.find((v: any) => v.name === FIXTURE.invalidBase).element;

  it('X1: the shared fixture: every valid element is accepted, every invalid one refused, each for its own reason', () => {
    for (const valid of FIXTURE.valid) expect({ name: valid.name, refused: validateRepositoryElement(valid.element) }).toEqual({ name: valid.name, refused: null });
    const reasons = new Set<string>();
    for (const invalid of FIXTURE.invalid) {
      const element: any = { ...base, ...invalid.patch };
      if (invalid.patch.label_length) { delete element.label_length; element.label = 'x'.repeat(invalid.patch.label_length); }
      const refused = validateRepositoryElement(element);
      expect({ name: invalid.name, refused: refused === null ? 'ACCEPTED' : 'refused' }).toEqual({ name: invalid.name, refused: 'refused' });
      reasons.add(String(refused));
    }
    // Not one blanket rule: the fourteen cases are refused by at least ten distinct checks.
    expect(reasons.size).toBeGreaterThanOrEqual(10);
    expect(FIXTURE.byteBudget).toBe(LIFECYCLE_REPOSITORY_BYTE_BUDGET);
    expect(FIXTURE.grantCapDefault).toBe(LIFECYCLE_REPOSITORY_GRANT_CAP_DEFAULT);
    expect(FIXTURE.elementSchema.required.slice().sort()).toEqual(Object.keys(base).sort());
  });

  it('X2: per-record isolation: an unknown target, a vanished credential and an invalid field each omit ONE record with its reason; the rest ship', () => {
    const section = buildRepositorySection(rows({
      repositories: [record(1), record(2), record(3, { credential_ref: 'forge/gone' }), record(4, { url: 'not a git url' }), record(5)],
      attachments: [attachment(1, 'group', G1, 1), attachment(2, 'group', uuidOf('group:missing'), 2), attachment(3, 'group', G1, 3),
        attachment(4, 'group', G1, 4), attachment(5, 'group', G1, 5)],
    }), EXPORTED_SET, { baseBytes: 1000 });
    const status = (i: number) => section.statuses.get(uuidOf(`repository:${i}`));
    expect([1, 2, 3, 4, 5].map(status)).toEqual([EXPORTED, OMITTED.unknownTarget, OMITTED.invalidField, OMITTED.invalidField, EXPORTED]);
    expect(section.keys.repositories!.map((r) => r.id)).toEqual([uuidOf('repository:1'), uuidOf('repository:5')]);
    for (const element of section.keys.repositories!) expect(validateRepositoryElement(element)).toBeNull();
  });

  it('X3: filter, never fail: only exported active human Accounts and relevant Groups; a Project attachment ships its filtered read grantees; outside the ceiling contributes nothing', () => {
    const section = buildRepositorySection(rows({
      repositories: [record(1), record(2), record(3, { credential_ref: CREDENTIAL.name })],
      attachments: [attachment(1, 'group', G2, 1), attachment(2, 'project', P1, 2), attachment(3, 'group', G1, 3)],
      projectGrants: [{ project_id: P1, subject_type: 'user', subject_id: U1 }, { project_id: P1, subject_type: 'user', subject_id: uuidOf('account:unexported') },
        { project_id: P1, subject_type: 'group', subject_id: G1 }, { project_id: P1, subject_type: 'group', subject_id: G2 }],
    }), EXPORTED_SET, { baseBytes: 1000 });
    // G2 is not a relevant Group: record 1 has no readable grantee.
    expect(section.statuses.get(uuidOf('repository:1'))).toBe(OMITTED.noReadableGrantee);
    const two = section.keys.repositories!.find((r) => r.id === uuidOf('repository:2'))!;
    expect(two.grants.map((g) => `${g.subject_type}:${g.subject_id}`)).toEqual([`group:${G1}`, `user:${U1}`]);
    expect(two.grants.every((g) => g.operation === 'read' && g.consent_ref === `attachment:${uuidOf(`attachment:2:project:${P1}`)}`)).toBe(true);
    // Record 3 names a credential whose ceiling is empty: its Group attachment contributes nothing.
    expect(section.statuses.get(uuidOf('repository:3'))).toBe(OMITTED.noReadableGrantee);
  });

  it('X4: own grant budget: the most recently attached records are omitted first, never the snapshot; the existing caps are untouched', () => {
    const repos = [1, 2, 3, 4].map((i) => record(i));
    const projectGrants = [U1, U2].map((u) => ({ project_id: P1, subject_type: 'user', subject_id: u }));
    // Attachment minutes 40, 10, 30, 20: least recently attached first = 2, 4, 3, 1.
    const attachments = [attachment(1, 'project', P1, 40), attachment(2, 'project', P1, 10), attachment(3, 'project', P1, 30), attachment(4, 'project', P1, 20)];
    const section = buildRepositorySection(rows({ repositories: repos, attachments, projectGrants }), EXPORTED_SET, { baseBytes: 1000, grantCap: 5 });
    expect(section.keys.repositories!.map((r) => r.id)).toEqual([uuidOf('repository:2'), uuidOf('repository:4')]);
    expect(section.statuses.get(uuidOf('repository:3'))).toBe(OMITTED.grantBudget);
    expect(section.statuses.get(uuidOf('repository:1'))).toBe(OMITTED.grantBudget);
    expect(section.grantCount).toBe(4);
    // The cap reads LIFECYCLE_REPOSITORY_GRANT_CAP, bounded, and defaults to 20,000.
    expect([lifecycleRepositoryGrantCap(undefined), lifecycleRepositoryGrantCap('7'), lifecycleRepositoryGrantCap('1000000'), lifecycleRepositoryGrantCap('x')])
      .toEqual([20000, 7, 100000, 20000]);
  });

  it('X5: own byte budget: a record that would cross it is omitted byte_budget, deterministically', () => {
    const repos = [1, 2, 3].map((i) => record(i));
    const attachments = [attachment(1, 'group', G1, 1), attachment(2, 'group', G1, 2), attachment(3, 'group', G1, 3)];
    const one = buildRepositorySection(rows({ repositories: repos.slice(0, 1), attachments: attachments.slice(0, 1) }), EXPORTED_SET, { baseBytes: 0 });
    const perRecord = Buffer.byteLength(JSON.stringify(one.keys.repositories![0])) + 1;
    const budget = Buffer.byteLength(JSON.stringify({ ...one.keys, repositories: [] })) + 2 * perRecord;
    const section = buildRepositorySection(rows({ repositories: repos, attachments }), EXPORTED_SET, { baseBytes: 0, byteBudget: budget });
    expect([1, 2, 3].map((i) => section.statuses.get(uuidOf(`repository:${i}`)))).toEqual([EXPORTED, EXPORTED, OMITTED.byteBudget]);
  });

  it('X6: the maximum-size snapshot of the shared fixture is published within the byte budget and parses; without the budget it would not', () => {
    const spec = FIXTURE.maximumSnapshot;
    const accounts = Array.from({ length: spec.accounts }, (_, i) => ({ id: uuidOf(`account:${i}`), label: `a${i}`.padEnd(spec.labelLength, 'x') }));
    const c = config(accounts.map((a) => a.id));
    const payload = createLifecyclePayload(c, baseRows(accounts, [G1]) as any, 1, 1_800_000_000);
    const repositories = Array.from({ length: spec.repositories }, (_, i) => record(i, {
      display_name: `r${i}`.padEnd(spec.labelLength, 'y'),
      url: `https://forge.example.org/team/${String(i).padEnd(spec.urlLength - 'https://forge.example.org/team/'.length - 4, 'z')}.git`,
    }));
    const attachments = repositories.map((_, i) => attachment(i, 'project', uuidOf(`project:max:${i}`), i));
    const projectGrants = repositories.flatMap((_, i) => Array.from({ length: spec.grantsPerRepository }, (__, k) => ({
      project_id: uuidOf(`project:max:${i}`), subject_type: 'user', subject_id: accounts[(i * spec.grantsPerRepository + k) % accounts.length].id,
    })));
    const input = rows({ repositories, attachments, projectGrants, projectIds: attachments.map((a) => a.target_id) });
    const { payload: full, statuses } = withRepositorySection(payload, input);
    const text = JSON.stringify(full);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LIFECYCLE_REPOSITORY_BYTE_BUDGET);
    expect(() => parseLifecycleJson(text)).not.toThrow();
    const values = [...statuses.values()];
    expect(values.filter((v) => v === EXPORTED).length).toBeGreaterThan(0);
    expect(values.filter((v) => v === OMITTED.byteBudget).length).toBeGreaterThan(0);
    for (const element of (full as any).repositories) expect(validateRepositoryElement(element)).toBeNull();
    // The omitted ones are the most recently attached: every exported index is below every omitted one.
    const index = (id: string) => repositories.findIndex((r) => r.id === id);
    const exported = [...statuses].filter(([, v]) => v === EXPORTED).map(([id]) => index(id));
    const omitted = [...statuses].filter(([, v]) => v === OMITTED.byteBudget).map(([id]) => index(id));
    expect(Math.max(...exported)).toBeLessThan(Math.min(...omitted));
    // The control: the same input without the byte budget crosses the 8 MiB parser limit and is refused.
    const unbounded = buildRepositorySection(input, { accountIds: new Set(accounts.map((a) => a.id)), groupIds: new Set([G1]) },
      { baseBytes: Buffer.byteLength(JSON.stringify(payload)), byteBudget: Number.MAX_SAFE_INTEGER, grantCap: 100000 });
    expect(() => parseLifecycleJson(JSON.stringify({ ...payload, ...unbounded.keys }))).toThrow('LIFECYCLE_EXPORT_REFUSED');
  });

  it('X7: nothing to export: no key at all, and the payload is byte-identical to the one without repositories', () => {
    const accounts = [{ id: U1, label: 'u1' }];
    const payload = createLifecyclePayload(config([U1]), baseRows(accounts, [G1]) as any, 1, 1_800_000_000);
    const before = JSON.stringify(payload);
    expect(JSON.stringify(withRepositorySection(payload, undefined).payload)).toBe(before);
    expect(JSON.stringify(withRepositorySection(payload, rows({})).payload)).toBe(before);
    const detached = withRepositorySection(payload, rows({ repositories: [record(1)] }));
    expect(JSON.stringify(detached.payload)).toBe(before);
    expect(detached.statuses.get(uuidOf('repository:1'))).toBe(OMITTED.noReadableGrantee);
    const unregistered = withRepositorySection(payload, rows({ repositories: [record(1, { state: 'unregistered' })], attachments: [attachment(1, 'group', G1, 1)] }));
    expect(JSON.stringify(unregistered.payload)).toBe(before);
    expect(unregistered.statuses.size).toBe(0);
  });

  it('X8: a disabled record ships active (its map stays readable, stale) with enabled false; the declarations ride beside it', () => {
    const payload = createLifecyclePayload(config([U1]), baseRows([{ id: U1, label: 'u1' }], [G1]) as any, 1, 1_800_000_000);
    const { payload: full } = withRepositorySection(payload, rows({
      repositories: [record(1, { enabled: false, state: 'disabled', credential_ref: CREDENTIAL.name })], attachments: [attachment(1, 'group', G1, 1)],
      credentials: [{ ...CREDENTIAL, audience_ceiling_groups: [G1] }],
    }));
    const element = (full as any).repositories[0];
    expect([element.active, element.enabled, element.credential_ref]).toEqual([true, false, CREDENTIAL.name]);
    // CodeMap v2 RM-1b (section 4.2): the declarations carry the provider, the API base, the scope, usableBy and the ceiling.
    expect((full as any).forge_hosts).toEqual([{ host: HOST.host, port: null, schemes: ['https', 'ssh'], ssh_host_key: null, allow_private_address: false, require_credential: false,
      provider_type: 'git', api_base_url: null }]);
    expect((full as any).forge_credentials).toEqual([{ name: CREDENTIAL.name, host: HOST.host, port: null, allowed_url_prefixes: CREDENTIAL.allowed_url_prefixes,
      credential_scope: 'repo', provider_type: 'git', org_name: null, usable_by: [], audience_ceiling_groups: [G1], audience_ceiling_projects: [] }]);
    expect([element.owner_principal_id, element.registrant, element.branch_mode, element.extra_branches, element.release_globs, element.max_tracked_branches, 'project_id' in element])
      .toEqual([U1, U1, 'auto', [], [], 3, false]);
    // The keys come after every existing key, so the existing elements' bytes are unchanged.
    expect(Object.keys(full).slice(-3)).toEqual(['repositories', 'forge_hosts', 'forge_credentials']);
  });
});

// ═══════════════════════════ (S) shapes ═══════════════════════════

describe('(S) record shapes (design sections 3.1, 3.3, 3.4)', () => {
  it('S1: a URL falls under a host declaration by host, scheme and port (null = the scheme default)', () => {
    expect(parseGitUrl('https://Forge.Example.org/team/a.git')).toEqual({ scheme: 'https', host: 'forge.example.org', port: null });
    expect(parseGitUrl('ssh://git@forge.example.org:2222/team/a.git')).toEqual({ scheme: 'ssh', host: 'forge.example.org', port: 2222 });
    expect(parseGitUrl('git@forge.example.org:team/a.git')).toEqual({ scheme: 'ssh', host: 'forge.example.org', port: null });
    expect(hostAdmits(HOST, parseGitUrl('https://forge.example.org/x'))).toBe(true);
    expect(hostAdmits(HOST, parseGitUrl('https://forge.example.org:443/x'))).toBe(true);
    expect(hostAdmits(HOST, parseGitUrl('https://forge.example.org:8443/x'))).toBe(false);
    expect(hostAdmits({ ...HOST, port: 2222, schemes: ['ssh'] }, parseGitUrl('ssh://git@forge.example.org:2222/x'))).toBe(true);
    expect(hostAdmits({ ...HOST, port: 2222, schemes: ['ssh'] }, parseGitUrl('git@forge.example.org:x'))).toBe(false);
    expect(hostAdmits({ ...HOST, schemes: ['ssh'] }, parseGitUrl('https://forge.example.org/x'))).toBe(false);
    expect(hostAdmits(HOST, parseGitUrl('https://evil.example.org/x'))).toBe(false);
  });

  it('S2: prefixes and the audience ceiling', () => {
    expect(prefixAdmits(['https://forge.example.org/team/'], 'https://forge.example.org/team/a.git')).toBe(true);
    expect(prefixAdmits(['https://forge.example.org/team/'], 'https://forge.example.org/other/a.git')).toBe(false);
    const credential = { audience_ceiling_groups: [G1], audience_ceiling_projects: [P1] };
    expect([ceilingAdmits(credential, { type: 'group', id: G1 }), ceilingAdmits(credential, { type: 'project', id: P1.toUpperCase() }),
      ceilingAdmits(credential, { type: 'group', id: P1 }), ceilingAdmits(credential, { type: 'project', id: G1 })]).toEqual([true, true, false, false]);
  });

  it('S3: the attach target is exactly one of {group} or {project}', () => {
    expect(parseAttachTarget({ group: G1.toUpperCase() })).toEqual({ type: 'group', id: G1 });
    expect(parseAttachTarget({ project: P1, stepUpToken: 'x' }, ['stepUpToken'])).toEqual({ type: 'project', id: P1 });
    const code = (fn: () => unknown) => { try { fn(); return 'none'; } catch (e) { return (e as KnowledgeRepositoryError).code; } };
    expect(code(() => parseAttachTarget({ group: G1, project: P1 }))).toBe('REPOSITORY_TARGET_INVALID');
    expect(code(() => parseAttachTarget({}))).toBe('REPOSITORY_TARGET_INVALID');
    expect(code(() => parseAttachTarget({ group: 'not-a-uuid' }))).toBe('REPOSITORY_FIELD_INVALID');
    expect(code(() => parseAttachTarget({ service: G1 }))).toBe('UNKNOWN_FIELD');
  });

  it('S4: interval, quiet window and branch', () => {
    const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e) { return (e as KnowledgeRepositoryError).code; } };
    expect([1, 24, 168].map((v) => code(() => checkedIntervalHours(v)))).toEqual(['ok', 'ok', 'ok']);
    expect([0, 169, 1.5, '24'].map((v) => code(() => checkedIntervalHours(v)))).toEqual(Array(4).fill('REPOSITORY_FIELD_INVALID'));
    expect(checkedQuietWindow('22:00-06:00')).toBe('22:00-06:00');
    expect(code(() => checkedQuietWindow('24:00-06:00'))).toBe('REPOSITORY_FIELD_INVALID');
    expect(checkedBranch('release/1.x')).toBe('release/1.x');
    expect(['../main', 'a..b', 'x.lock', '/a', 'a b'].map((v) => code(() => checkedBranch(v)))).toEqual(Array(5).fill('REPOSITORY_FIELD_INVALID'));
  });
});

// ═══════════════════════════ (Z) scopes and targets ═══════════════════════════

describe('(Z) the scope object and the change targets (ruling R10)', () => {
  it('Z1: knowledge-repositories:read|write|admin exist, are mintable, and only the /knowledge-repositories family (and, since CodeMap v2 RM-1b, the /code-map reads) names them', () => {
    for (const scope of ['knowledge-repositories:read', 'knowledge-repositories:write', 'knowledge-repositories:admin']) {
      expect(ALL_SCOPES).toContain(scope);
      expect(MINTABLE_SCOPES).toContain(scope);
    }
    const cases: Array<[string, string, string]> = [
      ['GET', '/knowledge-repositories', 'knowledge-repositories:read'],
      ['GET', '/knowledge-repositories/x', 'knowledge-repositories:read'],
      ['GET', '/knowledge-repositories/forge-hosts', 'knowledge-repositories:read'],
      ['POST', '/knowledge-repositories', 'knowledge-repositories:write'],
      ['PATCH', '/knowledge-repositories/x', 'knowledge-repositories:write'],
      ['POST', '/knowledge-repositories/x/attachments', 'knowledge-repositories:write'],
      ['DELETE', '/knowledge-repositories/x/attachments/y', 'knowledge-repositories:write'],
      ['POST', '/knowledge-repositories/x/unregister', 'knowledge-repositories:write'],
      ['POST', '/knowledge-repositories/forge-hosts', 'knowledge-repositories:admin'],
      ['PATCH', '/knowledge-repositories/forge-hosts/x', 'knowledge-repositories:admin'],
      ['POST', '/knowledge-repositories/forge-credentials', 'knowledge-repositories:admin'],
      ['PATCH', '/knowledge-repositories/forge-credentials/x', 'knowledge-repositories:admin'],
      // fail closed: anything else under the mount is root's (exact rules, no prefix)
      ['GET', '/knowledge-repositories/a/b/c', 'root'],
      ['GET', '/knowledge-repositories/x/attachments', 'root'],
      ['GET', '/knowledge-repositories/forge-hosts/x', 'root'],
      ['GET', '/knowledge-repositories/forge-credentials/x', 'root'],
      ['PATCH', '/knowledge-repositories/forge-hosts', 'root'],
      ['PATCH', '/knowledge-repositories/forge-credentials', 'root'],
      ['PATCH', '/knowledge-repositories', 'root'],
      ['POST', '/knowledge-repositories/forge-hosts/attachments', 'root'],
      ['POST', '/knowledge-repositories/forge-credentials/unregister', 'root'],
      ['DELETE', '/knowledge-repositories/forge-hosts/attachments/y', 'root'],
      ['POST', '/knowledge-repositories/forge-hosts/x', 'root'],
      ['PUT', '/knowledge-repositories/forge-hosts', 'root'],
      ['DELETE', '/knowledge-repositories/x', 'root'],
      ['PUT', '/knowledge-repositories/x', 'root'],
      ['POST', '/knowledge-repositories/x/erase', 'root'],
      // CodeMap v2 RM-1b (E961(b)): Rebuild now, org discovery and the five CodeMap reads; exact rules again.
      ['POST', '/knowledge-repositories/x/rebuild', 'knowledge-repositories:write'],
      ['POST', '/knowledge-repositories/forge-credentials/x/discover', 'knowledge-repositories:write'],
      ['POST', '/knowledge-repositories/forge-hosts/rebuild', 'root'],
      ['POST', '/knowledge-repositories/forge-hosts/x/discover', 'root'],
      ['GET', '/knowledge-repositories/x/rebuild', 'root'],
      ['GET', '/code-map/repos/x/status', 'knowledge-repositories:read'],
      ['GET', '/code-map/repos/x/search', 'knowledge-repositories:read'],
      ['GET', '/code-map/repos/x/nodes/n/neighborhood', 'knowledge-repositories:read'],
      ['GET', '/code-map/repos/x/path', 'knowledge-repositories:read'],
      ['GET', '/code-map/repos/x/file', 'knowledge-repositories:read'],
      ['POST', '/code-map/repos/x/search', 'root'],
      ['GET', '/code-map/repos/x', 'root'],
      ['GET', '/code-map/repos/x/nodes/n', 'root'],
    ];
    expect(cases.map(([method, route]) => [method, route, requiredScopeFor(method, route)])).toEqual(cases);
  });

  it('Z2: a user role holds read and write, an operator admin too, a viewer read only', () => {
    expect(scopesForRole('user').filter((s) => s.startsWith('knowledge-repositories:'))).toEqual(['knowledge-repositories:read', 'knowledge-repositories:write']);
    expect(scopesForRole('operator').filter((s) => s.startsWith('knowledge-repositories:'))).toEqual(
      ['knowledge-repositories:read', 'knowledge-repositories:write', 'knowledge-repositories:admin']);
    expect(scopesForRole('viewer').filter((s) => s.startsWith('knowledge-repositories:'))).toEqual(['knowledge-repositories:read']);
  });

  it('Z3: the three change targets are IN, built, and each names who decides it', () => {
    expect(KNOWLEDGE_REPOSITORY_TARGET_TYPES).toEqual(['knowledge.repository_attach', 'knowledge.repository_unregister', 'knowledge.repository_erase']);
    for (const type of KNOWLEDGE_REPOSITORY_TARGET_TYPES) {
      expect(CHANGE_TARGET_TYPES).toContain(type);
      expect(BUILT_TARGET_TYPES).toContain(type);
    }
    expect(changeDecidersRule('knowledge.repository_attach')).toContain('the authority the requester lacks');
    expect(changeDecidersRule('knowledge.repository_unregister')).toContain("registrant");
    expect(changeDecidersRule('knowledge.repository_erase')).toBe('Root, or an administrator signed in to the dashboard, with step-up.');
  });
});

// ═══════════════════════════ (CM) CodeMap v2, slice RM-1b ═══════════════════════════
// CodeMap design v2 (owner ruling E961(b)) sections 2.4, 3.1, 4.1-4.3 and the R2-N1 build note.

describe('(CM) CodeMap v2 RM-1b: the pure halves', () => {
  const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e) { return (e as KnowledgeRepositoryError).code; } };

  it('CM1: B3 segment boundary: https://forge/org never admits https://forge/org-evil/repo.git; traversal, encoded dots, backslash, query, fragment and white space admit nothing', () => {
    const prefix = ['https://forge.example.org/org'];
    expect(prefixAdmits(prefix, 'https://forge.example.org/org/repo.git')).toBe(true);
    expect(prefixAdmits(prefix, 'https://forge.example.org/org.git')).toBe(true);
    expect(prefixAdmits(prefix, 'https://forge.example.org/org-evil/repo.git')).toBe(false);
    expect(prefixAdmits(prefix, 'https://forge.example.org/organisation/repo.git')).toBe(false);
    expect(prefixAdmits(['https://forge.example.org/org/'], 'https://forge.example.org/org-evil/repo.git')).toBe(false);
    expect(prefixAdmits(['git@forge.example.org:org'], 'git@forge.example.org:org/repo.git')).toBe(true);
    expect(prefixAdmits(['git@forge.example.org:org'], 'git@forge.example.org:org-evil/repo.git')).toBe(false);
    expect(prefixAdmits(['https://forge.example.org/org/repo.git'], 'https://forge.example.org/org/repo.git')).toBe(true);
    for (const bad of ['https://forge.example.org/org/../evil/x.git', 'https://forge.example.org/org/%2e%2e/x.git', 'https://forge.example.org/org/%2E/x.git',
      'https://forge.example.org/org\\x.git', 'https://forge.example.org/org/x.git?a=1', 'https://forge.example.org/org/x.git#f', 'https://forge.example.org/org/a b.git']) {
      expect({ bad, admitted: prefixAdmits(prefix, bad) }).toEqual({ bad, admitted: false });
    }
    for (const badPrefix of ['https://forge.example.org/org/..', 'ftp://forge.example.org/org', 'forge.example.org/org']) {
      expect({ badPrefix, location: canonicalGitLocation(badPrefix) }).toEqual({ badPrefix, location: null });
    }
  });

  it('CM2: B4 the closed positive release-glob allowlist: 18 vectors', () => {
    const accepted = ['release/*', 'releases/*', 'rel/*', 'hotfix/*', 'release/team-a/*', 'v1/*', 'v2.x/*', 'v10.3/*', 'prod', 'production', 'staging'];
    const refused = ['*', '**', '*/*', 'release/../feature/*', 'release/.hidden/*', 'users/*', 'feature/*', 'pr/*', 'wip/*', 'dev/*',
      'dependabot/npm_and_yarn/*', 'release/*.lock', 'release//x/*', 'release/a/b/*', 'release', 'release/?', 'release/[ab]/*', 'prod/*'];
    for (const glob of accepted) expect({ glob, ok: releaseGlobAdmitted(glob) }).toEqual({ glob, ok: true });
    for (const glob of refused) expect({ glob, ok: releaseGlobAdmitted(glob) }).toEqual({ glob, ok: false });
    expect(code(() => checkedReleaseGlobs(['release/*', 'feature/*']))).toBe('UNBOUNDED_BRANCH_GLOB_FORBIDDEN');
    expect(code(() => checkedReleaseGlobs(['users/*']))).toBe('UNBOUNDED_BRANCH_GLOB_FORBIDDEN');
    expect(code(() => checkedReleaseGlobs(['release/../feature/*']))).toBe('UNBOUNDED_BRANCH_GLOB_FORBIDDEN');
    expect(code(() => checkedReleaseGlobs(['release/*', 'release/*']))).toBe('INVALID_BRANCH_POLICY');
    expect(code(() => checkedReleaseGlobs(['release/*', 'rel/*', 'hotfix/*', 'v1/*', 'prod', 'staging']))).toBe('INVALID_BRANCH_POLICY');
    expect(checkedReleaseGlobs(['release/*', 'v2.x/*'])).toEqual(['release/*', 'v2.x/*']);
  });

  it("CM3: extra branches keep 178's grammar, the cap is 1..10 with 4..10 an administrator's, and the mode pairs with the branch", () => {
    expect(checkedExtraBranches(['develop', 'release/1.x'])).toEqual(['develop', 'release/1.x']);
    for (const bad of [['a..b'], ['x.lock'], ['/a'], ['feature/*'], ['a', 'a']]) expect(code(() => checkedExtraBranches(bad))).toBe('INVALID_BRANCH_NAME');
    expect(code(() => checkedExtraBranches(Array.from({ length: 11 }, (_, i) => `b${i}`)))).toBe('INVALID_BRANCH_POLICY');
    expect([1, 3].map((n) => code(() => checkedMaxTrackedBranches(n, false)))).toEqual(['ok', 'ok']);
    expect(code(() => checkedMaxTrackedBranches(4, false))).toBe('FORBIDDEN_CAP_ESCALATION');
    expect(code(() => checkedMaxTrackedBranches(10, true))).toBe('ok');
    expect([0, 11, 2.5, '3'].map((n) => code(() => checkedMaxTrackedBranches(n, true)))).toEqual(Array(4).fill('BRANCH_CAP_EXCEEDED'));
    expect(code(() => checkedBranchMode('all'))).toBe('INVALID_BRANCH_POLICY');
    expect(code(() => checkedBranchPair('pinned', null))).toBe('INVALID_BRANCH_POLICY');
    expect(code(() => checkedBranchPair('auto', 'main'))).toBe('INVALID_BRANCH_POLICY');
    expect([code(() => checkedBranchPair('pinned', 'main')), code(() => checkedBranchPair('auto', null))]).toEqual(['ok', 'ok']);
  });

  it('CM4: the element carries the binding and the policy; project_id is present exactly when named; the fixture valid set includes one', () => {
    const base = FIXTURE.valid.find((v: any) => v.name === FIXTURE.invalidBase).element;
    expect(validateRepositoryElement({ ...base, project_id: P1 })).toBeNull();
    expect(validateRepositoryElement({ ...base, project_id: null })).toBe('project_id');
    const { owner_principal_id: _owner, ...noOwner } = base;
    expect(validateRepositoryElement(noOwner)).toBe('keys');
    expect(FIXTURE.valid.some((v: any) => 'project_id' in v.element)).toBe(true);
    // A row without the binding (a database before 202) is omitted, never the snapshot.
    const section = buildRepositorySection(rows({ repositories: [record(1, { owner_principal_id: null })], attachments: [attachment(1, 'group', G1, 1)] }),
      EXPORTED_SET, { baseBytes: 1000 });
    expect(section.statuses.get(uuidOf('repository:1'))).toBe(OMITTED.invalidField);
    const named = buildRepositorySection(rows({ repositories: [record(2, { project_id: P1 })], attachments: [attachment(2, 'group', G1, 1)] }),
      EXPORTED_SET, { baseBytes: 1000 });
    expect(named.keys.repositories![0].project_id).toBe(P1);
  });

  it("CM5: STRICT repository-to-group access: a record's own project_id ships no grant; only an explicit Project attachment ships that Project's readers", () => {
    const groupOnly = buildRepositorySection(rows({
      repositories: [record(1, { project_id: P1 })], attachments: [attachment(1, 'group', G1, 1)],
      projectGrants: [{ project_id: P1, subject_type: 'user', subject_id: U1 }],
    }), EXPORTED_SET, { baseBytes: 1000 });
    expect(groupOnly.keys.repositories![0].grants.map((g) => `${g.subject_type}:${g.subject_id}`)).toEqual([`group:${G1}`]);
    const explicit = buildRepositorySection(rows({
      repositories: [record(1, { project_id: P1 })], attachments: [attachment(1, 'group', G1, 1), attachment(1, 'project', P1, 2)],
      projectGrants: [{ project_id: P1, subject_type: 'user', subject_id: U1 }],
    }), EXPORTED_SET, { baseBytes: 1000 });
    expect(explicit.keys.repositories![0].grants.map((g) => `${g.subject_type}:${g.subject_id}`)).toEqual([`group:${G1}`, `user:${U1}`]);
  });

  it('CM6: N3 a reader sees a uniform sync state; an administrator sees the granular state and the error code', () => {
    const sync = {
      repository_id: uuidOf('repository:1'), default_branch_resolved: 'main', tracked_branches: ['main'], pruned_branches: [], sync_state: 'error',
      last_rebuild_at: null, last_commit_sha: null, zero_node_file_count: 0, prescan_redacted_count: 2, branch_truncation_reason: null,
      last_error_code: 'address_refused', last_error_redacted: 'refused', updated_at: new Date(0),
    };
    const reader = syncView(sync, { administrator: false });
    expect([reader.state, 'lastErrorCode' in reader, 'prescanRedactedCount' in reader]).toEqual(['unavailable', false, false]);
    const admin = syncView(sync, { administrator: true });
    expect([admin.state, admin.lastErrorCode]).toEqual(['error', 'address_refused']);
    expect(syncView(null, { administrator: false })).toEqual({ state: 'pending' });
  });

  it('CM7: the "codemap" token is stripped before narrowing: alone it asks for code only; with Service ids it narrows to them and adds code; absent changes nothing', () => {
    const id = uuidOf('service:1');
    expect(splitCodemapSources([id])).toEqual({ sources: [id], codemap: undefined });
    expect(splitCodemapSources([])).toEqual({ sources: [], codemap: undefined });
    expect(splitCodemapSources(['codemap'])).toEqual({ sources: undefined, codemap: { include: true, only: true } });
    expect(splitCodemapSources(['codemap', id])).toEqual({ sources: [id], codemap: { include: true, only: false } });
    expect(KNOWLEDGE_CODEMAP_CATEGORY).toBe('relaybrain:codemap');
  });

  it('CM9: migration 202 restates EVERY predecessor target of 200, in order, plus exactly knowledge.repository_rebuild (drop-any-predecessor)', () => {
    const vocabulary = (file: string): string[] => {
      const text = fs.readFileSync(path.join(__dirname, '..', 'migrations', file), 'utf8');
      const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
      return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
    };
    const predecessor = vocabulary('200_gateway_change_targets.sql');
    const restated = vocabulary('202_codemap_cq2_cq3_contract.sql');
    const latest = vocabulary('215_f8_messaging_gateway_completion.sql');
    expect(predecessor).toHaveLength(77);
    const dropped = predecessor.filter((type) => !restated.includes(type));
    expect({ dropped }).toEqual({ dropped: [] });
    expect(restated).toEqual([...predecessor, 'knowledge.repository_rebuild']);
    expect(restated).toHaveLength(78);
    const f9ToolTargets = vocabulary('207_tool_registry.sql');
    expect(f9ToolTargets).toEqual([...restated, 'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set']);
    expect(latest).toEqual([...restated, 'gateway.broker_audience', 'gateway.watchdog_override']);
    const unionTargets = vocabulary('216_rc_approvals_target_type_union.sql');
    expect(unionTargets).toEqual([...f9ToolTargets, 'gateway.broker_audience', 'gateway.watchdog_override']);
    const latestSdC1 = vocabulary('219_connector_selectability.sql');
    expect(latestSdC1).toEqual([...unionTargets, 'task.connector_selection', 'service.selectability_share']);
    const latestX5 = vocabulary('228_execution_setting_change_requests.sql');
    expect(latestX5).toEqual([...latestSdC1, 'task.execution_settings']);
    const latestF7Q = vocabulary('232_principal_quota_overrides.sql');
    expect(latestF7Q).toEqual([...latestX5, 'principal.quota']);
    const latestRunnerS1 = vocabulary('234_invoker_provenance_and_disclosure.sql');
    expect(latestRunnerS1).toEqual([...latestF7Q, 'connector.invoker_disclosure']);
    expect([...CHANGE_TARGET_TYPES]).toEqual(latestRunnerS1);
  });

  it('CM8: the rebuild target is IN, registered and decided by the owner tier or an administrator', () => {
    expect(CHANGE_TARGET_TYPES).toContain('knowledge.repository_rebuild');
    expect(CHANGE_TARGET_TYPES).toContain('knowledge.repository_rebuild');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('../services/KnowledgeRepositoryRebuildChangeTargets');
    expect(changeDecidersRule('knowledge.repository_rebuild')).toContain('a live owner of a Group it is attached to');
  });
});