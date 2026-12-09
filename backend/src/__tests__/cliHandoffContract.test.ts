/**
 * cliHandoffContract.test.ts — the CLI step-up hand-off's pure contracts
 * (owner ruling E560, design sections 4.4, 5, 7.2, 7.3, 9.1, 10; slice CS-2),
 * on the fast tier. The routes, the act session and the sweeper are measured
 * over real rows in `cliHandoffsLive.test.ts`.
 */
import fs from 'fs';
import path from 'path';
import { canonicalize, canonicalSha256, CanonicalJsonError } from '../utils/jcs';
import {
  HANDOFF_ACTS, HANDOFF_BODY_LIMIT_BYTES, READ_HANDOFF_ACT, RENDERABLE_APPROVAL_KINDS, APPROVAL_APPROVE_FIELDS,
  RENDERABLE_CHANGE_TARGET_TYPES, UNRENDERED_CHANGE_TARGET_TYPES, APPROVAL_APPROVE_RESERVED_FIELDS, approvalRenderable,
  handoffActByName, matchHandoffRoute,
} from '../utils/cliHandoffActs';
import { normalizeHandoffPath, readHandoffAdmits } from '../utils/cliHandoffPaths';
import { actingVia } from '../utils/actingVia';
import { isLoginSessionKind, isStoredLoginSessionKind, isBearerCredentialKind } from '../utils/administratorSession';
import { equalHex, pairingPhraseFor, pkceS256Matches, ACT_TOKEN_PATTERN } from '../services/CliHandoffService';
import { cliHandoffsRouter, WindowCounter, CODE_VERIFIER_HEADER } from '../routes/cliHandoffs';
import { APPROVAL_KINDS } from '../services/ApprovalService';
import { CHANGE_TARGET_TYPES } from '../utils/changeTargets';
import { buildOpenApiSpec } from '../openapi/spec';
import { routeTransportClassFor } from '../utils/transportMap';
import { requiredScopeFor } from '../utils/scopeMap';
import { MCP_TOOLS } from '../mcp/registry';
import { runInCliHandoff, currentCliHandoff } from '../utils/cliHandoffContext';

describe('JCS (RFC 8785) over parsed JSON (design 4.4 item 4)', () => {
  it('matches the RFC 8785 section 3.2.4 example byte for byte', () => {
    const parsed = JSON.parse('{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],'
      + '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}');
    expect(canonicalize(parsed)).toBe('{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],'
      + '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}');
  });
  it('sorts members at every depth and is blind to key order', () => {
    expect(canonicalize({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
    expect(canonicalSha256({ x: 1, y: 2 })).toBe(canonicalSha256({ y: 2, x: 1 }));
    expect(canonicalSha256({ x: 1 })).not.toBe(canonicalSha256({ x: '1' }));
  });
  it('refuses what has no JSON form instead of coercing it', () => {
    for (const bad of [undefined, NaN, Infinity, () => 1, BigInt(1), new Date(0), { a: undefined }]) {
      expect(() => canonicalize(bad)).toThrow(CanonicalJsonError);
    }
  });
});

describe('the act registry (design 5, R4)', () => {
  it('carries exactly the v1 rows and nothing else', () => {
    expect(HANDOFF_ACTS.map((row) => row.name)).toEqual([
      'approval.approve', 'approval.deny', 'grant.revoke', 'grant.bulk_revoke', 'knowledge.source.register',
      'knowledge.shared-writer.add', 'knowledge.shared-writer.remove',
      'knowledge.repository.rebuild', 'knowledge.repository.attach', 'knowledge.repository.unregister',
    ]);
    expect(READ_HANDOFF_ACT).toBe('approvals.read');
    expect(HANDOFF_ACTS.map((row) => `${row.method} ${row.template} ${row.stepUpAction}`)).toEqual([
      'POST /approvals/:id/approve approval.decide', 'POST /approvals/:id/deny approval.decide',
      'DELETE /grants/:id grant.revoke', 'POST /grants/bulk-revoke grant.bulk_revoke',
      'POST /knowledge-source-registrations knowledge.source.register',
      'POST /knowledge-shared-writers knowledge.shared-writer.add',
      'POST /knowledge-shared-writers/remove knowledge.shared-writer.remove',
      'POST /knowledge-repositories/:id/rebuild knowledge.repository.rebuild',
      'POST /knowledge-repositories/:id/attachments knowledge.repository.attach',
      'POST /knowledge-repositories/:id/unregister knowledge.repository.unregister',
    ]);
    expect(HANDOFF_BODY_LIMIT_BYTES).toBe(65536);
  });
  it('has no row for any act the design lists as "not rows"', () => {
    for (const name of ['warrant.create', 'warrant.edit', 'warrant.resume', 'charter.approve', 'ownership.transfer',
      'group.manager_appoint', 'group.manager_remove', 'group.ownership_status', 'plugin.admin', 'review-release',
      'agent.mint', 'credential.reveal', 'credential.edit', 'grant.edit']) {
      expect(handoffActByName(name)).toBeNull();
    }
  });
  it('sends the drawer fields on approve and the reason on deny; only the browser adds the fingerprint confirmation', () => {
    expect(handoffActByName('approval.approve')!.startFields).toEqual(APPROVAL_APPROVE_FIELDS);
    expect(handoffActByName('approval.deny')!.startFields).toEqual(['reason']);
    expect(handoffActByName('knowledge.source.register')!.browserFields).toEqual(['confirmedFingerprint', 'confirmation']);
    expect(HANDOFF_ACTS.filter((row) => row.browserFields.length > 0).map((row) => row.name)).toEqual(['knowledge.source.register']);
  });
  it('reserves the fingerprint confirmation of a knowledge-source approval: no CLI sends it at start, and the drawer fields do not carry it (E597 4.4.3)', () => {
    expect([...APPROVAL_APPROVE_RESERVED_FIELDS]).toEqual(['fingerprintConfirmation']);
    expect(handoffActByName('approval.approve')!.reservedFields).toEqual(['fingerprintConfirmation']);
    expect((APPROVAL_APPROVE_FIELDS as readonly string[]).includes('fingerprintConfirmation')).toBe(false);
    expect(HANDOFF_ACTS.filter((row) => (row.reservedFields ?? []).length > 0).map((row) => row.name)).toEqual(['approval.approve']);
  });
  it('renders exactly the approval kinds that exist at this base (a new kind needs its renderer first)', () => {
    expect([...RENDERABLE_APPROVAL_KINDS].sort()).toEqual([...APPROVAL_KINDS].sort());
  });
  it('renders exactly the change target types that exist at this base, and fails closed on any other', () => {
    // A target type added to CHANGE_TARGET_TYPES reddens this until it is
    // placed BY NAME: renderable (its renderer exists and the pin is extended,
    // design 6.1, N4) or unrendered (the E597 amendment 4.4.3: the three
    // knowledge-source targets have no hand-off renderer in v1; KA-3 placed
    // knowledge.source_configuration here by name).
    expect([...RENDERABLE_CHANGE_TARGET_TYPES, ...UNRENDERED_CHANGE_TARGET_TYPES].sort()).toEqual([...CHANGE_TARGET_TYPES].sort());
    expect(RENDERABLE_CHANGE_TARGET_TYPES.filter((type) => (UNRENDERED_CHANGE_TARGET_TYPES as readonly string[]).includes(type))).toEqual([]);
    expect([...UNRENDERED_CHANGE_TARGET_TYPES]).toEqual(['knowledge.source_register', 'knowledge.source_certificate',
      // Repository map RM-1 (E538): no hand-off renderer for the three repository targets in RM-1.
      'knowledge.repository_erase',
      // Note erase design v1.4 section 6: decided on the dashboard only.
      'knowledge.note_erase',
      // DD-7 (document door section 10): so is a document erasure.
      'knowledge.document_erase',
      // KA-3 (E612): nor for the configuration target.
      'knowledge.source_configuration',
      // F2-MAIN S1 tranche 1:
      'service.lifecycle', 'knowledge.source_retire',
      'blueprint.lifecycle',
      // F2-MAIN T2a:
      'task.archive', 'task.delete', 'phase.delete', 'report.delete', 'task.owner_completion',
      // F2-MAIN T2b:
      'skill.owner', 'knowledge.forge_declaration',
      // F2-MAIN T3a:
      'identity.home_group', 'identity.main_appointment',
      'connector.register', 'connector.hold_enrolment', 'connector.hold',
      // F2-MAIN T3b:
      'appearance.change', 'webhook.change', 'litellm.change',
      'notification.endpoint', 'directory_group.reference', 'profile.definition',
      // F2-MAIN T3c:
      'task.stream_redact', 'task.native_quarantine',
      'project.create_group_owned', 'group.home_pointer',
      // F2-MAIN T3d:
      'identity.terminate', 'skill.lifecycle',
      'personality.rows', 'identity_provider.policy',
      // D1 Option A2 (E945, DQ3 Option A):
      'connector.object_cap',
      // Wave 10 F8:
      'gateway.installation_bind', 'gateway.venue_bind', 'gateway.venue_override',
      'identity.platform_link_revoke',
      // CodeMap v2 RM-1b (E961(b)): its hand-off row and renderer ship with RM-6.
      // F9 Tool Registry Slice 1 (E1053): decided via Approvals Hub / REST, no CLI hand-off renderer.
      'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set',
      // F8 v1.1 (E1116):
      'gateway.broker_audience', 'gateway.watchdog_override',
      // SD-C1 (E1298): decided on the dashboard.
      'task.connector_selection', 'service.selectability_share',
      // Execution Options v3.8 Slice X5 (E1368): decided on the dashboard.
      'task.execution_settings',
      // F7-QUOTA S2 (card 5908f92c): decided on the dashboard by an administrator.
      'principal.quota',
      // Runner identity S1 (card 7ad3f3f0): decided on the dashboard by an administrator.
      'connector.invoker_disclosure']);
    for (const targetType of UNRENDERED_CHANGE_TARGET_TYPES) {
      expect(approvalRenderable({ kind: 'change', change: { targetType } })).toEqual({ ok: false, kind: `change:${targetType}` });
    }
    expect(approvalRenderable({ kind: 'change', change: { targetType: 'grant.revoke' } })).toEqual({ ok: true });
    expect(approvalRenderable({ kind: 'change', change: { targetType: 'repository.map_erasure' } }))
      .toEqual({ ok: false, kind: 'change:repository.map_erasure' });
    expect(approvalRenderable({ kind: 'change', change: null })).toEqual({ ok: false, kind: 'change:unknown' });
    expect(approvalRenderable({ kind: 'some-new-kind' })).toEqual({ ok: false, kind: 'some-new-kind' });
    expect(approvalRenderable({ kind: 'grant' })).toEqual({ ok: true });
  });
  it('computes the step-up target as the handler decodes it', () => {
    const id = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
    const revoke = handoffActByName('grant.revoke')!;
    expect(matchHandoffRoute(revoke, 'DELETE', `/grants/${id}/`)).toEqual({ pathId: id.toLowerCase(), route: `/grants/${id.toLowerCase()}` });
    expect(revoke.targetId(id.toLowerCase(), {})).toBe(id.toLowerCase());
    expect(matchHandoffRoute(revoke, 'POST', `/grants/${id}`)).toBeNull();
    expect(matchHandoffRoute(revoke, 'DELETE', '/grants/bulk-revoke')).toBeNull();
    const bulk = handoffActByName('grant.bulk_revoke')!;
    expect(() => bulk.targetId(null, { ids: [id], dryRun: true })).toThrow();
    expect(() => bulk.targetId(null, { ids: [id, id.toLowerCase()], dryRun: false })).toThrow();
    expect(bulk.targetId(null, { ids: [id], dryRun: false })).toMatch(/^grant-ids-v1:[0-9a-f]{64}$/);
  });
});

describe('route binding (design 4.4 item 3, N7) and the read hand-off (C2b)', () => {
  it('normalizes case and one trailing slash and refuses everything else', () => {
    expect(normalizeHandoffPath('/Grants/ABC/')).toBe('/grants/abc');
    for (const bad of ['/grants/%2e', '/grants//x', 'grants', '/grants?x=1', '/grants/a b', '', 7]) {
      expect(normalizeHandoffPath(bad)).toBeNull();
    }
  });
  it('admits GET /approvals and GET /approvals/:id only', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    expect([readHandoffAdmits('GET', '/approvals'), readHandoffAdmits('GET', `/approvals/${id}`)]).toEqual([true, true]);
    expect([readHandoffAdmits('GET', '/approvals/requests/preview'), readHandoffAdmits('POST', '/approvals'),
      readHandoffAdmits('GET', `/approvals/${id}/x`), readHandoffAdmits('GET', '/grants')]).toEqual([false, false, false, false]);
  });
});

describe('codes, tokens and PKCE (design 4.1, 4.4 item 6)', () => {
  it('verifies PKCE S256 with the RFC 7636 appendix B vector', () => {
    expect(pkceS256Matches('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(true);
    expect(pkceS256Matches('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXl', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(false);
    expect(pkceS256Matches('short', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(false);
  });
  it('compares digests in constant time and never equal across lengths or types', () => {
    expect(equalHex('ab', 'ab')).toBe(true);
    expect([equalHex('ab', 'ac'), equalHex('ab', 'abc'), equalHex('', ''), equalHex(null, 'ab')]).toEqual([false, false, false, false]);
  });
  it('derives a three-word pairing phrase of 33 bits, the same on both sides', () => {
    const phrase = pairingPhraseFor('11111111-2222-4333-8444-555555555555', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    expect(phrase).toMatch(/^[bdfghjklmnprstvz][aeio][bdklmnrs][aeio](-[bdfghjklmnprstvz][aeio][bdklmnrs][aeio]){2}$/);
    expect(pairingPhraseFor('11111111-2222-4333-8444-555555555555', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(phrase);
    const seen = new Set<string>();
    for (let i = 0; i < 4000; i += 1) seen.add(pairingPhraseFor(`id-${i}`, 'x'.repeat(43)).split('-')[0]);
    expect(seen.size).toBeGreaterThan(1500);
    expect(seen.size).toBeLessThanOrEqual(2048);
  });
  it('shapes act tokens as rhca_ plus 32 base64url bytes', () => {
    expect(ACT_TOKEN_PATTERN.test(`rhca_${Buffer.alloc(32, 7).toString('base64url')}`)).toBe(true);
    expect(ACT_TOKEN_PATTERN.test('rh_live_x.y')).toBe(false);
  });
});

describe('the via mapping and the classification (design 7.3, R5, B5)', () => {
  it('maps an act session to the requester kind, never session', () => {
    expect(actingVia({ authMethod: 'cli_session', requesterKind: 'service' })).toBe('connector');
    expect(actingVia({ authMethod: 'cli_session', requesterKind: 'agent' })).toBe('agent');
    expect(actingVia({ authMethod: 'cli_session' })).toBe('connector');
    expect([actingVia({ authMethod: 'session' }), actingVia({ authMethod: 'dashboard_jwt' })]).toEqual(['session', 'session']);
    expect(actingVia({ authMethod: 'principal_api_key', principalKind: 'agent' })).toBe('agent');
  });
  it('admits cli_session as a login and a stored login kind, never a bearer', () => {
    expect([isLoginSessionKind('cli_session'), isStoredLoginSessionKind('cli_session'), isBearerCredentialKind('cli_session')])
      .toEqual([true, true, false]);
    expect(isStoredLoginSessionKind('dashboard_jwt')).toBe(false);
  });
  it('carries the hand-off context only inside the act session', () => {
    expect(currentCliHandoff()).toBeUndefined();
    runInCliHandoff({ handoffId: 'h', requestedByPrincipalId: 'r' }, () => {
      expect(currentCliHandoff()).toMatchObject({ handoffId: 'h', requestedByPrincipalId: 'r' });
    });
    expect(currentCliHandoff()).toBeUndefined();
  });
});

describe('the doors (design 7.2, 9.1, 10)', () => {
  it('serves EXACTLY the enumerated set of /auth/cli-handoffs routes', () => {
    const routes = (cliHandoffsRouter as any).stack.filter((layer: any) => layer.route)
      .flatMap((layer: any) => Object.keys(layer.route.methods).map((method) => `${method.toUpperCase()} ${layer.route.path}`));
    expect(routes.sort()).toEqual(['GET /:id', 'GET /:id/status', 'POST /', 'POST /:id/approve', 'POST /:id/deny', 'POST /:id/exchange']);
  });
  it('documents every door in OpenAPI', () => {
    const paths = (buildOpenApiSpec() as any).paths;
    expect(paths['/auth/cli-handoffs'].post).toBeDefined();
    expect(paths['/auth/cli-handoffs/{id}'].get).toBeDefined();
    expect(paths['/auth/cli-handoffs/{id}/approve'].post).toBeDefined();
    expect(paths['/auth/cli-handoffs/{id}/deny'].post).toBeDefined();
    expect(paths['/auth/cli-handoffs/{id}/exchange'].post).toBeDefined();
    expect(paths['/auth/cli-handoffs/{id}/status'].get).toBeDefined();
    expect(paths['/credentials/{id}/cli-handoff-requester'].post).toBeDefined();
    expect(JSON.stringify(paths['/auth/cli-handoffs/{id}/status'])).toContain(CODE_VERIFIER_HEADER);
  });
  it('classifies the hand-off family for the transport pin and the requester flag route for its handler gate', () => {
    expect(routeTransportClassFor('/auth/cli-handoffs')).toBe('any');
    expect(routeTransportClassFor('/auth/cli-handoffs/x/exchange')).toBe('any');
    expect(requiredScopeFor('POST', '/credentials/x/cli-handoff-requester')).toBe('authenticated');
    expect(requiredScopeFor('GET', '/credentials/x/cli-handoff-requester')).toBe('principals:admin');
  });
  it('puts none of it on MCP (stated omission, design 10)', () => {
    const names = MCP_TOOLS.map((tool) => tool.name);
    expect(names.filter((name) => /handoff|hand_off|cli_session|requester/.test(name))).toEqual([]);
  });
  it('throttles by a fixed window and answers the wait', () => {
    let now = 0;
    const counter = new WindowCounter(2, 1000, () => now);
    expect([counter.hit('k'), counter.hit('k'), counter.hit('k') > 0]).toEqual([0, 0, true]);
    expect(counter.blocked('k')).toBeGreaterThan(0);
    now = 1000;
    expect([counter.blocked('k'), counter.hit('k')]).toEqual([0, 0]);
  });

  it('maintains deterministic four-plane parity across CLI, REST, Dashboard, and stated MCP omission', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const cliMain = fs.readFileSync(path.join(repoRoot, 'cli/relayhall'), 'utf8');
    const cliHandoff = fs.readFileSync(path.join(repoRoot, 'cli/relayhall_handoff.py'), 'utf8');
    const frontendModel = fs.readFileSync(path.join(repoRoot, 'frontend/src/components/cliHandoff/cliHandoff.ts'), 'utf8');
    const frontendTarget = fs.readFileSync(path.join(repoRoot, 'frontend/src/components/cliHandoff/CliHandoffTarget.tsx'), 'utf8');
    const requesterControl = fs.readFileSync(path.join(repoRoot, 'frontend/src/components/connections/CliHandoffRequesterControl.tsx'), 'utf8');
    const docsCli = fs.readFileSync(path.join(repoRoot, 'docs/cli.md'), 'utf8');

    // Every act row + READ_HANDOFF_ACT (`approvals.read`) has a matching frontend renderer & act wording.
    for (const renderer of [...new Set(HANDOFF_ACTS.map((row) => row.renderer)), 'approvals-read']) {
      expect(frontendModel).toContain(`'${renderer}'`);
      expect(frontendTarget).toContain(`case '${renderer}':`);
    }
    for (const act of [...HANDOFF_ACTS.map((row) => row.name), READ_HANDOFF_ACT]) {
      expect(frontendModel).toContain(act === READ_HANDOFF_ACT ? '[READ_HANDOFF_ACT]:' : `'${act}':`);
    }

    // CLI shares the exact approve-drawer fields, code-verifier header, and hand-off verbs documented in docs/cli.md.
    const approveFieldsMatch = /APPROVAL_APPROVE_FIELDS = \(([\s\S]*?)\)/.exec(cliMain);
    expect(approveFieldsMatch).not.toBeNull();
    const cliApproveFields = [...approveFieldsMatch![1].matchAll(/['"]([A-Za-z]+)['"]/g)].map((m) => m[1]);
    expect([...cliApproveFields].sort()).toEqual([...APPROVAL_APPROVE_FIELDS].sort());
    expect(cliHandoff.toLowerCase()).toContain(CODE_VERIFIER_HEADER.toLowerCase());
    for (const row of HANDOFF_ACTS) {
      expect(docsCli).toContain(row.template.replace(':id', '{id}'));
    }
    expect(docsCli).toContain('GET /auth/cli-handoffs/{id}/status');
    expect(docsCli).toContain('approvals list');

    // Requester flag toggle stays on REST + Dashboard (`CliHandoffRequesterControl`) and off CLI & MCP.
    expect(requesterControl).toContain('/cli-handoff-requester');
    expect(cliMain).not.toContain('cli-handoff-requester');
    expect(cliHandoff).not.toContain('cli-handoff-requester');
    expect(MCP_TOOLS.map((tool) => tool.name).filter((name) => /handoff|hand_off|cli_session|requester/.test(name))).toEqual([]);
  });
});
