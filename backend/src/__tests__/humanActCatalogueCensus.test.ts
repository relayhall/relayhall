/**
 * F2 · MAIN S0 — Standard Refusal & Attributed Audit Census (`d20`, `E720`, `N6`, `m21`, `m26`, `m27`).
 */

import fs from 'fs';
import path from 'path';
import {
  API_KEY_NOT_FILEABLE_REASON,
  BEARER_ACT_REQUIRES_SESSION,
  E716_OVERRIDDEN_OUT_TARGETS,
  E720_OUT_TARGET_REASONS,
  HUMAN_ACT_CATALOGUE,
  HUMAN_ACT_THIRTY_CATALOGUE,
  buildHumanActRefusal,
  buildOutTargetRefusal,
  enrichBearerRefusalBody,
  getHumanActEntry,
  validateHumanActCatalogue,
} from '../utils/humanActs';
import {
  FAMILY_SCOPE_MAP,
  collectSelfDecisionRefs,
  defineChangeTarget,
  getChangeTargetDefinition,
  listRegisteredChangeTargets,
  resetChangeTargetTableForTests,
  unregisterChangeTarget,
} from '../utils/changeTargetTable';
import {
  CHANGE_TARGET_TYPES,
  changeDecidersRule,
  changeTargetAdmitsOwnerTier,
  changeTargetNeedsRootSession,
  changeTargetNeedsStoredSession,
  isChangeTargetType,
} from '../utils/changeTargets';
import { errorFromRest } from '../mcp/shape';
import {
  KNOWLEDGE_DOCUMENT_REVIEW_RELEASE_STEP_UP_ACTION,
  KNOWLEDGE_WRITE_CORE_REFUSALS,
} from '../services/KnowledgeWriteExecutor';

describe('d20: humanActCatalogueCensus (§4.2, §6.2, §8.1, §8.4, E720)', () => {
  it('validates the entire catalogue with zero errors', () => {
    const census = validateHumanActCatalogue();
    expect(census.errors).toEqual([]);
    expect(census.ok).toBe(true);
    expect(HUMAN_ACT_THIRTY_CATALOGUE).toHaveLength(30);
    expect(HUMAN_ACT_CATALOGUE.length).toBeGreaterThanOrEqual(142);
  });

  it('goes red on a row the rules forbid: the validator is fed bad rows', () => {
    const base = { act: 'probe', method: 'POST', route: '/probe', code: 'PROBE', status: 403 };
    const bad: Array<[string, Record<string, unknown>, RegExp]> = [
      ['no act id', { ...base, actId: '', path: 'not_by_nature', notFileableReason: 'a person does this' }, /Row missing actId/],
      ['no target and no reason', { ...base, actId: 'Z99', path: 'not_by_nature' }, /Z99: missing notFileableReason/],
      ['a blank reason', { ...base, actId: 'Z98', path: 'not_by_nature', notFileableReason: '   ' }, /Z98: missing notFileableReason/],
      ['a file row without a target', { ...base, actId: 'Z97', path: 'file' }, /Z97: path='file' but targetType is missing/],
      ['a file row naming an unbuilt target', { ...base, actId: 'Z96', path: 'file', targetType: 'no.such.target' }, /Z96: path='file' names unbuilt target/],
      ['a later row without its reason', { ...base, actId: 'Z95', path: 'later', targetType: 'no.such.target' }, /Z95: path='later' missing notFileableReason/],
      ['a later row without its planned target', { ...base, actId: 'Z94', path: 'later', notFileableReason: 'later' }, /Z94: path='later' missing planned targetType/],
      ['a non-file row naming a target', { ...base, actId: 'Z93', path: 'not_by_nature', targetType: 'task.owner', notFileableReason: 'r' }, /Z93: path='not_by_nature' must not name targetType/],
    ];
    for (const [label, row, expected] of bad) {
      const verdict = validateHumanActCatalogue([row as never]);
      expect({ label, ok: verdict.ok }).toEqual({ label, ok: false });
      expect(verdict.errors.join('\n')).toMatch(expected);
    }
  });

  it('goes red for every shipped row once its target or its reason is taken away', () => {
    const shipped = [...HUMAN_ACT_CATALOGUE, ...HUMAN_ACT_THIRTY_CATALOGUE];
    expect(shipped.length).toBeGreaterThan(100);
    const survivors: string[] = [];
    for (const row of shipped) {
      // The row as shipped is clean on its own; the same row stripped of what its path needs is not.
      expect({ actId: row.actId, errors: validateHumanActCatalogue([row]).errors }).toEqual({ actId: row.actId, errors: [] });
      const stripped = row.path === 'file'
        ? { ...row, targetType: undefined }
        : { ...row, notFileableReason: undefined };
      if (validateHumanActCatalogue([stripped]).ok) survivors.push(row.actId);
    }
    expect(survivors).toEqual([]);
  });

  it('defines all 30 A-1..A-30 acts with standard refusal shape and exact audit flags', () => {
    expect(HUMAN_ACT_THIRTY_CATALOGUE).toHaveLength(30);
    const seenIds = new Set<string>();

    for (let i = 1; i <= 30; i += 1) {
      const expectedId = `A-${i}`;
      const entry = getHumanActEntry(expectedId);
      expect(entry).toBeDefined();
      seenIds.add(expectedId);

      const refusal = buildHumanActRefusal(entry!);
      expect(refusal.standard).toBe(BEARER_ACT_REQUIRES_SESSION);
      expect(refusal.actId).toBe(expectedId);
      expect(typeof refusal.suggestion).toBe('string');
      expect(refusal.suggestion.length).toBeGreaterThan(10);

      const hasFile = refusal.file !== undefined;
      const hasNotFileable = refusal.notFileable !== undefined;
      expect(hasFile !== hasNotFileable).toBe(true);

      if (refusal.file) {
        expect(refusal.file.targetType.length).toBeGreaterThan(0);
        expect(refusal.file.hint).toContain(refusal.file.targetType);
      }
      if (refusal.notFileable) {
        expect(refusal.notFileable.reason.length).toBeGreaterThan(10);
      }
    }
    expect(seenIds.size).toBe(30);

    // Reads A-15 and A-28 are audit-exempt per §4.2
    expect(getHumanActEntry('A-15')?.readExemptFromAudit).toBe(true);
    expect(getHumanActEntry('A-28')?.readExemptFromAudit).toBe(true);

    // Newly audited acts in §4.2 are marked auditInS0: true
    for (const newActId of ['A-8', 'A-9', 'A-10', 'A-11', 'A-12', 'A-19', 'A-20', 'A-21']) {
      expect(getHumanActEntry(newActId)?.auditInS0).toBe(true);
    }
  });

  it('covers all §8.4 gate rows and Z1..Z15 role-token gates with valid refusal blocks', () => {
    for (const entry of HUMAN_ACT_CATALOGUE) {
      const refusal = buildHumanActRefusal(entry);
      expect(refusal.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
      expect(refusal.actId).toBe(entry.actId);
      expect(Boolean(refusal.file) !== Boolean(refusal.notFileable)).toBe(true);
    }
  });

  it('enforces Ruling E720 and E716 on the 12 permanent OUT_TARGET_TYPES (plus credential.rotate)', () => {
    const expectedTwelveE720 = [
      'credential.transport',
      'credential.expiry',
      'credential.reveal',
      'project.is_hidden',
      'project.visibility',
      'task.visibility',
      'resource.agent_visibility',
      'knowledge.personal_consent',
      'knowledge.shared_read',
      'service.owner_plane',
      'credential.extend',
      'agent.mint',
    ];
    expect(expectedTwelveE720).toHaveLength(12);
    for (const outType of [...expectedTwelveE720, 'credential.rotate']) {
      expect(E720_OUT_TARGET_REASONS[outType]).toBeDefined();
      expect(E720_OUT_TARGET_REASONS[outType].length).toBeGreaterThan(15);

      const refusal = buildOutTargetRefusal(outType);
      expect(refusal.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
      expect(refusal.notFileable?.reason).toBe(E720_OUT_TARGET_REASONS[outType]);
      expect(refusal.file).toBeUndefined();
    }

    // E716 overridden targets must not be in E720_OUT_TARGET_REASONS
    for (const overridden of E716_OVERRIDDEN_OUT_TARGETS) {
      expect(E720_OUT_TARGET_REASONS[overridden]).toBeUndefined();
    }
  });
});

describe('DD-5 KD1: review-release of a paused document is a session act with a fresh step-up', () => {
  const bearerPropose = (authMethod: string): any => ({
    method: 'POST',
    baseUrl: '/api/knowledge-writes',
    path: '/propose',
    originalUrl: '/api/knowledge-writes/propose',
    authMethod,
    body: { kind: 'document', action: 'review-release', ref: 'fixture.sealed.address' },
    query: {},
  });
  const refusal = (code: string) => ({ success: false, error: 'Refused', code, status: 'refused', refusedBy: 'core' });

  it('binds the row to the executor: its step-up action, its refusal code and that code\'s status', () => {
    const entry = getHumanActEntry('KD1');
    expect(entry).toBeDefined();
    expect(entry!.stepUpAction).toBe(KNOWLEDGE_DOCUMENT_REVIEW_RELEASE_STEP_UP_ACTION);
    expect(entry!.matchCodes).toEqual([entry!.code]);
    expect(KNOWLEDGE_WRITE_CORE_REFUSALS[entry!.code as keyof typeof KNOWLEDGE_WRITE_CORE_REFUSALS]).toBe(entry!.status);
    expect([entry!.method, entry!.route, entry!.path, entry!.conditional]).toEqual(['POST', '/knowledge-writes/propose', 'not_by_nature', 'code_only']);
    expect(validateHumanActCatalogue([entry!]).errors).toEqual([]);
  });

  it('enriches a bearer not_released_by_owner refusal with KD1 and its not-fileable reason; other refusals on the shared route and session callers stay as they are', () => {
    const code = getHumanActEntry('KD1')!.code;
    const enriched = enrichBearerRefusalBody(bearerPropose('principal_api_key'), 403, refusal(code));
    expect([enriched.standard, enriched.actId, enriched.file]).toEqual([BEARER_ACT_REQUIRES_SESSION, 'KD1', undefined]);
    expect(enriched.notFileable?.reason).toMatch(/login session with a fresh step-up/);
    const other = enrichBearerRefusalBody(bearerPropose('principal_api_key'), 403, refusal('refused'));
    expect([other.standard, other.actId]).toEqual([undefined, undefined]);
    const session = enrichBearerRefusalBody(bearerPropose('session'), 403, refusal(code));
    expect([session.standard, session.actId]).toEqual([undefined, undefined]);
  });
});

describe('N6 & §8.2–8.3: defineChangeTarget and selfDecision metadata (m27)', () => {
  afterEach(() => {
    resetChangeTargetTableForTests();
  });

  it('registers all 38 CHANGE_TARGET_TYPES with family scopes and explicit selfDecision modes', () => {
    const registered = listRegisteredChangeTargets();
    expect(registered.length).toBe(CHANGE_TARGET_TYPES.length);

    const validModes = [
      'never_self_decided_by_requester',
      'admin_step_up_only',
      'main_family_scope_except_own',
      'account_owner_or_admin',
    ];

    for (const targetType of CHANGE_TARGET_TYPES) {
      const def = getChangeTargetDefinition(targetType);
      expect(def).toBeDefined();
      expect(FAMILY_SCOPE_MAP[def!.family]).toBeDefined();
      expect(Array.isArray(def!.actIds)).toBe(true);
      expect(validModes).toContain(def!.selfDecision.mode);
    }

    // Spot-check the four §4.4 self-decision modes:
    expect(getChangeTargetDefinition('grant.rows')?.selfDecision.mode).toBe('never_self_decided_by_requester');
    expect(getChangeTargetDefinition('identity.role')?.selfDecision.mode).toBe('admin_step_up_only');
    expect(getChangeTargetDefinition('knowledge.source_configuration')?.selfDecision.mode).toBe('admin_step_up_only');
    expect(getChangeTargetDefinition('credential.scopes')?.selfDecision.mode).toBe('main_family_scope_except_own');
    expect(getChangeTargetDefinition('warrant.revoke')?.selfDecision.mode).toBe('main_family_scope_except_own');
    expect(getChangeTargetDefinition('project.owner')?.selfDecision.mode).toBe('account_owner_or_admin');
    expect(getChangeTargetDefinition('task.access')?.selfDecision.mode).toBe('account_owner_or_admin');
  });

  it('collects case (c) and case (d) principal refs from selfDecision metadata', () => {
    const cRefs = collectSelfDecisionRefs(
      'credential.revoke',
      { target_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { holderPrincipalId: '11111111-1111-4111-8111-111111111111' },
      {},
    );
    expect(cRefs.caseCHolderIds).toEqual(['11111111-1111-4111-8111-111111111111']);

    const dRefs = collectSelfDecisionRefs(
      'task.account_owner',
      { target_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      {},
      { accountOwnerPrincipalId: '33333333-3333-4333-8333-333333333333' },
    );
    expect(dRefs.caseDPrincipalIds).toEqual(['33333333-3333-4333-8333-333333333333']);
  });

  it('m27: mutating a target definition in CHANGE_TARGET_TABLE dynamically changes target helpers', () => {
    expect(changeTargetNeedsRootSession('identity.create')).toBe(true);
    expect(changeTargetAdmitsOwnerTier('task.access')).toBe(true);

    // RF-1: a SEEDED target can no longer be re-declared with another
    // decider (defineChangeTarget refuses the drift), so the helpers' dynamic
    // reading is proven on a target only this test defines, then re-defines.
    const original = getChangeTargetDefinition('task.access')!;
    const probe = 'phase.rf1_dynamic_probe';
    defineChangeTarget({ ...original, type: probe });
    try {
      expect(changeTargetAdmitsOwnerTier(probe)).toBe(true);
      defineChangeTarget({
        ...original,
        type: probe,
        filerTier: 'administrator',
        decider: 'root',
        storedSession: false,
        selfDecision: {
          mode: 'admin_step_up_only',
        },
      });

      expect(changeTargetAdmitsOwnerTier(probe)).toBe(false);
      expect(changeTargetNeedsRootSession(probe)).toBe(true);
      expect(changeTargetNeedsStoredSession(probe)).toBe(false);
      expect(changeDecidersRule(probe)).toContain('root session');
      expect(isChangeTargetType(probe)).toBe(true);
      expect(() => defineChangeTarget({ ...original, decider: 'root' })).toThrow(/re-declares its decider authority/);
    } finally {
      unregisterChangeTarget(probe);
    }
  });
});

describe('m21: enrichBearerRefusalBody & MCP errorFromRest standard refusal wiring', () => {
  it('enriches bearer 403 bodies with standard, actId, suggestion, and file/notFileable', () => {
    const reqBearer: any = {
      method: 'DELETE',
      baseUrl: '/api/tasks',
      path: '/11111111-1111-4111-8111-111111111111',
      originalUrl: '/api/tasks/11111111-1111-4111-8111-111111111111',
      authMethod: 'principal_api_key',
      body: {},
      query: {},
    };
    const enriched = enrichBearerRefusalBody(reqBearer, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enriched.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enriched.actId).toBe('X2');
    expect(enriched.file?.targetType).toBe('task.delete');

    const reqSkillOwner: any = {
      method: 'PUT',
      baseUrl: '/api/skills',
      path: '/11111111-1111-4111-8111-111111111111/owner',
      originalUrl: '/api/skills/11111111-1111-4111-8111-111111111111/owner',
      authMethod: 'principal_api_key',
      headers: { 'if-match': '"22222222-2222-4222-8222-222222222222"' },
      body: { ownerPrincipalId: '33333333-3333-4333-8333-333333333333', reason: 'transfer skill owner' },
      query: {},
    };
    const enrichedSkillOwner = enrichBearerRefusalBody(reqSkillOwner, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedSkillOwner.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedSkillOwner.actId).toBe('X5');
    expect(enrichedSkillOwner.file?.targetType).toBe('skill.owner');
    expect(enrichedSkillOwner.file?.targetId).toBe('11111111-1111-4111-8111-111111111111');
    expect(enrichedSkillOwner.file?.change).toEqual({
      ownerPrincipalId: '33333333-3333-4333-8333-333333333333',
      expectedRevision: '22222222-2222-4222-8222-222222222222',
      reason: 'transfer skill owner',
    });

    const reqForgeHost: any = {
      method: 'POST',
      baseUrl: '/api/knowledge-repositories',
      path: '/forge-hosts',
      originalUrl: '/api/knowledge-repositories/forge-hosts',
      authMethod: 'principal_api_key',
      body: { host: 'git.example.org', schemes: ['https'] },
      query: {},
    };
    const enrichedForgeHost = enrichBearerRefusalBody(reqForgeHost, 403, {
      success: false,
      code: 'FORGE_DECLARATION_REQUIRES_ADMINISTRATOR',
      error: 'Forbidden',
    });
    expect(enrichedForgeHost.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedForgeHost.actId).toBe('RP3');
    expect(enrichedForgeHost.file?.targetType).toBe('knowledge.forge_declaration');
    expect(enrichedForgeHost.file?.change).toEqual({
      kind: 'host',
      operation: 'declare',
      host: 'git.example.org',
      schemes: ['https'],
    });

    const reqHomeGroup: any = {
      method: 'PUT',
      baseUrl: '/api/principals',
      path: '/11111111-1111-4111-8111-111111111111/home-group',
      originalUrl: '/api/principals/11111111-1111-4111-8111-111111111111/home-group',
      authMethod: 'principal_api_key',
      body: { groupId: '22222222-2222-4222-8222-222222222222' },
      query: {},
    };
    const enrichedHomeGroup = enrichBearerRefusalBody(reqHomeGroup, 403, {
      success: false,
      code: 'REQUIRES_LOGIN_SESSION',
      error: 'Forbidden',
    });
    expect(enrichedHomeGroup.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedHomeGroup.actId).toBe('PR8');
    expect(enrichedHomeGroup.file?.targetType).toBe('identity.home_group');
    expect(enrichedHomeGroup.file?.targetId).toBe('11111111-1111-4111-8111-111111111111');
    expect(enrichedHomeGroup.file?.change).toEqual({
      groupId: '22222222-2222-4222-8222-222222222222',
    });

    const reqMainAppt: any = {
      method: 'POST',
      baseUrl: '/api/principals',
      path: '/33333333-3333-4333-8333-333333333333/owner-control',
      originalUrl: '/api/principals/33333333-3333-4333-8333-333333333333/owner-control',
      authMethod: 'principal_api_key',
      body: { enabled: true },
      query: {},
    };
    const enrichedMainAppt = enrichBearerRefusalBody(reqMainAppt, 403, {
      success: false,
      code: 'OWNER_SESSION_REQUIRED',
      error: 'Forbidden',
    });
    expect(enrichedMainAppt.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedMainAppt.actId).toBe('PR9');
    expect(enrichedMainAppt.file?.targetType).toBe('identity.main_appointment');
    expect(enrichedMainAppt.file?.targetId).toBe('33333333-3333-4333-8333-333333333333');
    expect(enrichedMainAppt.file?.change).toEqual({ enabled: true });

    const reqConnectorRegister: any = {
      method: 'POST',
      baseUrl: '/api/services',
      path: '/',
      originalUrl: '/api/services',
      authMethod: 'principal_api_key',
      body: { slug: 'my-conn', name: 'My Conn', kind: 'connector', stepUpToken: 'ignored' },
      query: {},
    };
    const enrichedConnectorRegister = enrichBearerRefusalBody(reqConnectorRegister, 403, {
      success: false,
      code: 'SESSION_ONLY',
      error: 'Forbidden',
    });
    expect(enrichedConnectorRegister.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedConnectorRegister.actId).toBe('SV1');
    expect(enrichedConnectorRegister.file?.targetType).toBe('connector.register');
    expect(enrichedConnectorRegister.file?.targetId).toBe('my-conn');
    expect(enrichedConnectorRegister.file?.change).toEqual({
      slug: 'my-conn',
      name: 'My Conn',
      kind: 'connector',
    });

    const reqHoldBatchSet: any = {
      method: 'POST',
      baseUrl: '/api/connector-holds',
      path: '/batch-set',
      originalUrl: '/api/connector-holds/batch-set',
      authMethod: 'principal_api_key',
      body: {
        connectorIds: ['55555555-5555-4555-8555-555555555555'],
        reasonCode: 'quota-reached',
        reasonText: 'Cap reached',
        stepUpToken: 'ignored',
      },
      query: {},
    };
    const enrichedHoldBatchSet = enrichBearerRefusalBody(reqHoldBatchSet, 403, {
      success: false,
      code: 'SESSION_ONLY',
      error: 'Forbidden',
    });
    expect(enrichedHoldBatchSet.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedHoldBatchSet.actId).toBe('CH3');
    expect(enrichedHoldBatchSet.file?.targetType).toBe('connector.hold');
    expect(enrichedHoldBatchSet.file?.targetId).toBe('55555555-5555-4555-8555-555555555555');
    expect(enrichedHoldBatchSet.file?.change).toEqual({
      operation: 'set',
      connectorIds: ['55555555-5555-4555-8555-555555555555'],
      reasonCode: 'quota-reached',
      reasonText: 'Cap reached',
    });

    const reqHoldRelease: any = {
      method: 'POST',
      baseUrl: '/api/connector-holds',
      path: '/44444444-4444-4444-8444-444444444444/release',
      originalUrl: '/api/connector-holds/44444444-4444-4444-8444-444444444444/release',
      authMethod: 'principal_api_key',
      body: { durationHours: 12, extraShare: 25, reason: 'ignored' },
      query: {},
    };
    const enrichedHoldRelease = enrichBearerRefusalBody(reqHoldRelease, 403, {
      success: false,
      code: 'SESSION_ONLY',
      error: 'Forbidden',
    });
    expect(enrichedHoldRelease.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedHoldRelease.actId).toBe('CH5');
    expect(enrichedHoldRelease.file?.targetType).toBe('connector.hold');
    expect(enrichedHoldRelease.file?.targetId).toBe('44444444-4444-4444-8444-444444444444');
    expect(enrichedHoldRelease.file?.change).toEqual({
      operation: 'release',
      durationHours: 12,
      extraShare: 25,
    });

    const reqAppearance: any = {
      method: 'PUT',
      baseUrl: '/api/appearance',
      path: '/',
      originalUrl: '/api/appearance',
      authMethod: 'principal_api_key',
      body: { displayName: 'RelayHall Org', accentColor: '#2563EB', stepUpToken: 'ignored' },
      query: {},
    };
    const enrichedAppearance = enrichBearerRefusalBody(reqAppearance, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedAppearance.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedAppearance.actId).toBe('R1');
    expect(enrichedAppearance.file?.targetType).toBe('appearance.change');
    expect(enrichedAppearance.file?.targetId).toBe('singleton');
    expect(enrichedAppearance.file?.change).toEqual({
      operation: 'save',
      displayName: 'RelayHall Org',
      accentColor: '#2563EB',
    });

    const reqPluginPolicy: any = {
      method: 'PUT',
      baseUrl: '/api/plugin-admin',
      path: '/sample-plugin/policy',
      originalUrl: '/api/plugin-admin/sample-plugin/policy',
      authMethod: 'principal_api_key',
      body: { availability: 'available', clearChoices: true, stepUpToken: 'ignored' },
      query: {},
    };
    const enrichedPluginPolicy = enrichBearerRefusalBody(reqPluginPolicy, 403, {
      success: false,
      code: 'PLUGIN_ADMIN_REQUIRES_SESSION',
      error: 'Forbidden',
    });
    expect(enrichedPluginPolicy.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedPluginPolicy.actId).toBe('PL1');
    expect(enrichedPluginPolicy.file?.targetType).toBe('plugin.capability');
    expect(enrichedPluginPolicy.file?.targetId).toBe('sample-plugin');
    expect(enrichedPluginPolicy.file?.change).toEqual({
      operation: 'policy',
      availability: 'available',
      clearChoices: true,
    });

    const reqStreamRedact: any = {
      method: 'POST',
      baseUrl: '/api/tasks',
      path: '/11111111-1111-4111-8111-111111111111/stream/22222222-2222-4222-8222-222222222222/redact',
      originalUrl: '/api/tasks/11111111-1111-4111-8111-111111111111/stream/22222222-2222-4222-8222-222222222222/redact',
      authMethod: 'principal_api_key',
      body: { mode: 'tombstone', reason: 'secret-hygiene' },
      query: {},
    };
    const enrichedStreamRedact = enrichBearerRefusalBody(reqStreamRedact, 403, {
      success: false,
      code: 'ROOT_REQUIRED',
      error: 'Task stream redaction is root-only',
    });
    expect(enrichedStreamRedact.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedStreamRedact.actId).toBe('T7');
    expect(enrichedStreamRedact.file?.targetType).toBe('task.stream_redact');
    expect(enrichedStreamRedact.file?.targetId).toBe('11111111-1111-4111-8111-111111111111');
    expect(enrichedStreamRedact.file?.change).toEqual({
      entryId: '22222222-2222-4222-8222-222222222222',
      mode: 'tombstone',
      reason: 'secret-hygiene',
    });

    const reqGroupOwnedProject: any = {
      method: 'POST',
      baseUrl: '/api/projects',
      path: '/',
      originalUrl: '/api/projects',
      authMethod: 'principal_api_key',
      body: {
        name: 'Governed Project',
        ownerPrincipalId: '33333333-3333-4333-8333-333333333333',
        projectId: '44444444-4444-4444-8444-444444444444',
        stepUpToken: 'ignored',
      },
      query: {},
    };
    const enrichedGroupOwnedProject = enrichBearerRefusalBody(reqGroupOwnedProject, 403, {
      success: false,
      code: 'GROUP_OWNER_SESSION_ONLY',
      error: 'Forbidden',
    });
    expect(enrichedGroupOwnedProject.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedGroupOwnedProject.actId).toBe('PJ6');
    expect(enrichedGroupOwnedProject.file?.targetType).toBe('project.create_group_owned');
    expect(enrichedGroupOwnedProject.file?.targetId).toBe('44444444-4444-4444-8444-444444444444');
    expect(enrichedGroupOwnedProject.file?.change).toEqual({
      name: 'Governed Project',
      ownerPrincipalId: '33333333-3333-4333-8333-333333333333',
      projectId: '44444444-4444-4444-8444-444444444444',
    });

    const reqClearHomePointers: any = {
      method: 'DELETE',
      baseUrl: '/api/groups',
      path: '/33333333-3333-4333-8333-333333333333/home-pointers',
      originalUrl: '/api/groups/33333333-3333-4333-8333-333333333333/home-pointers',
      authMethod: 'principal_api_key',
      body: {},
      query: {},
    };
    const enrichedClearHomePointers = enrichBearerRefusalBody(reqClearHomePointers, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedClearHomePointers.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedClearHomePointers.actId).toBe('R17');
    expect(enrichedClearHomePointers.file?.targetType).toBe('group.home_pointer');
    expect(enrichedClearHomePointers.file?.targetId).toBe('33333333-3333-4333-8333-333333333333');
    expect(enrichedClearHomePointers.file?.change).toEqual({
      operation: 'clear',
    });

    const quarantineSnapshotBody = {
      schemaVersion: 1,
      deploymentId: 'dep-1',
      storeId: 'store-1',
      snapshotSha256: 'a'.repeat(64),
      taskId: '11111111-1111-4111-8111-111111111111',
      bindRows: [],
      consumeRows: [],
      jobs: [],
      outbox: [],
      artifacts: [],
      manifest: { ok: true },
    };
    const reqQuarantineImport: any = {
      method: 'POST',
      baseUrl: '/api/tasks',
      path: '/11111111-1111-4111-8111-111111111111/native-executions/quarantine',
      originalUrl: '/api/tasks/11111111-1111-4111-8111-111111111111/native-executions/quarantine',
      authMethod: 'principal_api_key',
      body: quarantineSnapshotBody,
      query: {},
    };
    const enrichedQuarantineImport = enrichBearerRefusalBody(reqQuarantineImport, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedQuarantineImport.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedQuarantineImport.actId).toBe('T8');
    expect(enrichedQuarantineImport.file?.targetType).toBe('task.native_quarantine');
    expect(enrichedQuarantineImport.file?.targetId).toBe('11111111-1111-4111-8111-111111111111');
    expect(enrichedQuarantineImport.file?.change).toEqual({
      ...quarantineSnapshotBody,
      dryRun: false,
    });

    const reqQuarantineDryRun: any = {
      method: 'POST',
      baseUrl: '/api/tasks',
      path: '/11111111-1111-4111-8111-111111111111/native-executions/quarantine/dry-run',
      originalUrl: '/api/tasks/11111111-1111-4111-8111-111111111111/native-executions/quarantine/dry-run',
      authMethod: 'principal_api_key',
      body: quarantineSnapshotBody,
      query: {},
    };
    const enrichedQuarantineDryRun = enrichBearerRefusalBody(reqQuarantineDryRun, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedQuarantineDryRun.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedQuarantineDryRun.actId).toBe('T9');
    expect(enrichedQuarantineDryRun.file?.targetType).toBe('task.native_quarantine');
    expect(enrichedQuarantineDryRun.file?.targetId).toBe('11111111-1111-4111-8111-111111111111');
    expect(enrichedQuarantineDryRun.file?.change).toEqual({
      ...quarantineSnapshotBody,
      dryRun: true,
    });
  });

  it('converts fileable acts to notFileable when caller is api_key or legacy_api_key (§6.2)', () => {
    for (const authMethod of ['api_key', 'legacy_api_key']) {
      const reqLegacy: any = {
        method: 'PATCH',
        baseUrl: '/api/tasks',
        path: '/11111111-1111-4111-8111-111111111111/access',
        originalUrl: '/api/tasks/11111111-1111-4111-8111-111111111111/access',
        authMethod,
        body: { restricted: true, reason: 'legacy key test' },
        query: {},
      };
      const enriched = enrichBearerRefusalBody(reqLegacy, 403, {
        success: false,
        code: 'FORBIDDEN',
        error: 'Forbidden',
      });
      expect(enriched.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
      expect(enriched.actId).toBe('X1');
      expect(enriched.file).toBeUndefined();
      expect(enriched.notFileable?.reason).toBe(API_KEY_NOT_FILEABLE_REASON);
    }
  });

  it('includes per-id results[] on batch archive/update routes (T5, T11, Z8)', () => {
    const reqBatch: any = {
      method: 'POST',
      baseUrl: '/api/tasks',
      path: '/bulk-archive',
      originalUrl: '/api/tasks/bulk-archive',
      authMethod: 'principal_api_key',
      body: {},
      query: {},
    };
    const enriched = enrichBearerRefusalBody(reqBatch, 200, {
      success: true,
      results: [
        { id: '11111111-1111-4111-8111-111111111111', archived: false, code: 'FORBIDDEN', error: 'Forbidden' },
        { id: '22222222-2222-4222-8222-222222222222', archived: false, code: 'FORBIDDEN', error: 'Forbidden' },
      ],
    });
    expect(Array.isArray(enriched.results)).toBe(true);
    expect((enriched.results as any[])[0]).toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'T5',
      file: expect.objectContaining({ targetType: 'task.archive' }),
    });
    const reqTerminate: any = {
      method: 'POST',
      baseUrl: '/api/principals',
      path: '/11111111-1111-4111-8111-111111111111/terminate',
      originalUrl: '/api/principals/11111111-1111-4111-8111-111111111111/terminate',
      authMethod: 'principal_api_key',
      body: { reason: 'retire account' },
      query: {},
    };
    const enrichedTerminate = enrichBearerRefusalBody(reqTerminate, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedTerminate.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedTerminate.actId).toBe('PR7');
    expect(enrichedTerminate.file?.targetType).toBe('identity.terminate');
    expect(enrichedTerminate.file?.targetId).toBe('11111111-1111-4111-8111-111111111111');
    expect(enrichedTerminate.file?.change).toEqual({
      principalId: '11111111-1111-4111-8111-111111111111',
      reason: 'retire account',
    });

    const reqSkillPublish: any = {
      method: 'POST',
      baseUrl: '/api/skills',
      path: '/22222222-2222-4222-8222-222222222222/versions/3/publish',
      originalUrl: '/api/skills/22222222-2222-4222-8222-222222222222/versions/3/publish',
      authMethod: 'principal_api_key',
      body: { note: 'publish v3' },
      query: {},
    };
    const enrichedSkillPublish = enrichBearerRefusalBody(reqSkillPublish, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedSkillPublish.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedSkillPublish.actId).toBe('S1');
    expect(enrichedSkillPublish.file?.targetType).toBe('skill.lifecycle');
    expect(enrichedSkillPublish.file?.targetId).toBe('22222222-2222-4222-8222-222222222222');
    expect(enrichedSkillPublish.file?.change).toEqual({
      operation: 'publish',
      version: 3,
      note: 'publish v3',
    });

    const reqPersonalityCreate: any = {
      method: 'POST',
      baseUrl: '/api/personalities',
      path: '/',
      originalUrl: '/api/personalities',
      authMethod: 'principal_api_key',
      body: { slug: 'ops-review', name: 'Ops Reviewer', description: 'Reviews ops', content: 'Check everything' },
      query: {},
    };
    const enrichedPersonalityCreate = enrichBearerRefusalBody(reqPersonalityCreate, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedPersonalityCreate.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedPersonalityCreate.actId).toBe('PE1');
    expect(enrichedPersonalityCreate.file?.targetType).toBe('personality.rows');
    expect(enrichedPersonalityCreate.file?.targetId).toBe('ops-review');
    expect(enrichedPersonalityCreate.file?.change).toEqual({
      operation: 'create',
      slug: 'ops-review',
      name: 'Ops Reviewer',
      description: 'Reviews ops',
      content: 'Check everything',
    });

    const reqIdpCreate: any = {
      method: 'POST',
      baseUrl: '/api/identity-providers',
      path: '/',
      originalUrl: '/api/identity-providers',
      authMethod: 'principal_api_key',
      body: { name: 'corp-oidc', issuer: 'https://idp.example.org', clientId: 'rh-client' },
      query: {},
    };
    const enrichedIdpCreate = enrichBearerRefusalBody(reqIdpCreate, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedIdpCreate.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedIdpCreate.actId).toBe('R36');
    expect(enrichedIdpCreate.file?.targetType).toBe('identity_provider.policy');
    expect(enrichedIdpCreate.file?.targetId).toBe('https://idp.example.org');

    const reqIdpInvite: any = {
      method: 'POST',
      baseUrl: '/api/identity-providers',
      path: '/11111111-1111-4111-8111-111111111111/invitations',
      originalUrl: '/api/identity-providers/11111111-1111-4111-8111-111111111111/invitations',
      authMethod: 'principal_api_key',
      body: { externalSubject: 'sub-1' },
      query: {},
    };
    const enrichedIdpInvite = enrichBearerRefusalBody(reqIdpInvite, 403, {
      success: false,
      code: 'FORBIDDEN',
      error: 'Forbidden',
    });
    expect(enrichedIdpInvite.standard).toBe('BEARER_ACT_REQUIRES_SESSION');
    expect(enrichedIdpInvite.actId).toBe('R42');
    expect(enrichedIdpInvite.file).toBeUndefined();
    expect(enrichedIdpInvite.notFileable?.reason).toContain('one-time invitation code');
  });

  it('does not enrich session-authenticated 403 responses', () => {
    const reqSession: any = {
      method: 'PATCH',
      baseUrl: '/api/tasks',
      path: '/11111111-1111-4111-8111-111111111111/access',
      originalUrl: '/api/tasks/11111111-1111-4111-8111-111111111111/access',
      authMethod: 'dashboard_jwt',
      body: {},
      query: {},
    };
    const original = { success: false, code: 'FORBIDDEN', error: 'Forbidden' };
    const enriched = enrichBearerRefusalBody(reqSession, 403, original);
    expect(enriched.standard).toBeUndefined();
  });

  it('formats fileable and non-fileable standard refusals in MCP errorFromRest (§8.5)', () => {
    const fileableMcp = errorFromRest('relayhall_task_archive', 403, {
      error: 'Archiving a task requires a browser session',
      code: 'HUMAN_ARCHIVE_REQUIRED',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'T4',
      suggestion: 'Sign in at the dashboard or file task.archive.',
      file: {
        door: 'POST /delegation/access-requests',
        mcp: 'relayhall_access_request',
        cli: 'relayhall access-request file',
        kind: 'change',
        targetType: 'task.archive',
        fields: ['reason'],
        hint: 'POST /delegation/access-requests with targetType "task.archive"',
      },
    });
    expect(fileableMcp.message).toContain(
      'A person decides this: file with relayhall_access_request (action `file`, kind `change`, targetType `task.archive`).',
    );
    expect(fileableMcp.message).not.toContain('Use relayhall_principal_whoami');

    const notFileableMcp = errorFromRest('relayhall_warrant_list', 403, {
      error: 'Pin loosening is not fileable',
      code: 'SESSION_REQUIRED',
      standard: 'BEARER_ACT_REQUIRES_SESSION',
      actId: 'CR2',
      suggestion: 'Sign in at the dashboard with step-up.',
      notFileable: {
        reason: E720_OUT_TARGET_REASONS['credential.transport'],
      },
    });
    expect(notFileableMcp.message).toContain(`Not fileable: ${E720_OUT_TARGET_REASONS['credential.transport']}.`);
    expect(notFileableMcp.message).not.toContain('Use relayhall_principal_whoami');
  });
});

describe('m26: E708 newly audited acts structural and unit pins (§4.2, §8.1)', () => {
  const src = (rel: string) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  it('pins auditService.record calls in every newly audited service method', () => {
    const tdb = src('services/TaskManagerDB.ts');
    expect(tdb).toContain("action: 'task.delete'");
    expect(tdb).toContain("newStatus === 'skipped' ? 'task.subtask.skip' : 'task.subtask.reject'");

    const tas = src('services/TaskAccessService.ts');
    expect(tas).toContain("action: 'task.access.set'");

    const phs = src('services/PhaseService.ts');
    expect(phs).toContain("action: 'phase.access.set'");
    expect(phs).toContain("action: 'phase.delete'");

    const rep = src('services/ReportManager.ts');
    expect(rep).toContain("action: 'report.soft_delete'");

    const sr = src('services/ServiceRegistry.ts');
    expect(sr).toContain("action: 'service.retire'");
    expect(sr).toContain("action: 'service.descriptor_retire'");
    expect(sr).toContain("action: 'service.delete'");
  });
});
