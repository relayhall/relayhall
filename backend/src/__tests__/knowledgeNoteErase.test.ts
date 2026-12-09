/**
 * THE `knowledge.note_erase` TARGET — the parts that need no database (note
 * erase design v1.4, ratified by owner ruling E794 with the answers of E785
 * and E786; section 8 tests 1, 4, 6, 8, 11 and 14). The live suite
 * `knowledgeNoteEraseTargetLive.test.ts` measures filing, deciding, the order
 * and the receipt through the production router on a real PostgreSQL.
 *
 * Both sides of every census are derived from definitions (the target table,
 * the migration file, the catalogue, the revert lists, the OpenAPI paths),
 * never from a hand-written count.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const ASSERTION_KEY = crypto.generateKeyPairSync('ed25519');
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({
  'ne-unit': (ASSERTION_KEY.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
});
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'ne-unit';

/* eslint-disable @typescript-eslint/no-var-requires */
const {
  BUILT_TARGET_TYPES, CHANGE_TARGET_TYPES, STORED_SESSION_TARGETS, changeDecidersRule, getChangeTargetDefinition,
  resetChangeTargetTableForTests,
} = require('../utils/changeTargets');
const { UNRENDERED_CHANGE_TARGET_TYPES, RENDERABLE_CHANGE_TARGET_TYPES, approvalRenderable } = require('../utils/cliHandoffActs');
const { HUMAN_ACT_CATALOGUE, HUMAN_ACT_THIRTY_CATALOGUE, validateHumanActCatalogue } = require('../utils/humanActs');
const { CHANGE_DATE_REVERT_TARGETS, CHANGE_TASK_REVERT_TARGETS, changeRevertService } = require('../services/ChangeRevertService');
const { lifetimeOptions, parseChangeLifetime } = require('../services/ChangeLifetime');
const { appliedEffectForRequester, changeRequesterView, changeRecordForRequester, changeEventsForRequester } = require('../services/ChangeRequestService');
const {
  ERASURE_ORDER_CLAIMS, ERASURE_ORDER_LIFETIME_SECONDS, ERASURE_ORDER_TYP, ASSERTION_TYP, WRITE_ASSERTION_TYP,
  knowledgeAssertionJwks, resetKnowledgeAssertionKeysetCache, signKnowledgeErasureOrder,
} = require('../services/KnowledgeAssertionSigner');
const { issueKnowledgeErasureApplyContext } = require('../services/KnowledgeErasureApplyContext');
const {
  GOVERNOR_PROPOSAL_TITLES_RESIDUAL, NOTE_ERASE_REFUSAL_CODES, NOTE_ERASE_RESIDUAL_LINES, NOTE_ERASE_TARGET,
  applyNoteEraseTarget, noteEraseBeforeForRequester, noteEraseOrderState, noteEraseView, pythonCanonicalJson, receiptIdOf,
  verifyNoteEraseReceipt, verifyNoteEraseRefusal,
} = require('../services/KnowledgeNoteEraseChangeTargets');

/**
 * FIXTURE — every string the source's erasure executor can print as
 * `{"ok": false, "refused": <code>}` about THE ORDER OR ITS RUN, copied byte for
 * byte from RelayBrain at dcf479a3ff1c39dffb2a8fa1ef3737c30354c03d. A drift on
 * either side (the executor renames a refusal, or the core's list changes) is a
 * red test here and a review event. Paths are in the RelayBrain repository.
 */
const RELAYBRAIN_RECORDABLE_REFUSALS: Record<string, string> = {
  // src/relaybrain/security.py:64-65 ORDER_REFUSALS, raised by verify_erasure_order (security.py:89-125) and
  // re-raised by src/relaybrain/foundation/postgres/erasure.py:295 (parse_order)
  'order unsigned': 'security.py:64; erasure.py:243,248,250,252,267,308,603,772',
  'order type': 'security.py:64,94',
  'order key unknown': 'security.py:64,97',
  'order signature': 'security.py:64,95,104,112',
  'order issuer': 'security.py:64,106',
  'order audience': 'security.py:65,108',
  'order claims': 'security.py:65,110-123',
  'order source mismatch': 'security.py:65,117',
  'order not yet valid': 'security.py:65,125',
  'order expired': 'security.py:65,82; erasure.py:623',
  // src/relaybrain/foundation/postgres/erasure.py (execute_order and _resolve_cli_order)
  'unknown reference': 'erasure.py:631',
  'order ref_sha256 does not match ref': 'erasure.py:299,634',
  'erasure needs a tombstoned head: retire the live note first': 'erasure.py:636',
  'order ref_sha256 does not match existing request': 'erasure.py:610',
  'order request_id mismatch': 'erasure.py:784',
};

/**
 * FIXTURE — what the same executor prints that is NOT recordable, and why:
 * operator configuration and host errors, shapes of the operator's own
 * arguments, and database messages passed through as free text (which may
 * carry digests, session names or other detail the request must not hold).
 * They say nothing about the order the owner approved; the operator fixes the
 * host and runs the same order again.
 */
const RELAYBRAIN_NOT_RECORDABLE: Record<string, string> = {
  'config file required (--config): the order trust settings live only there': 'erasure.py:708 operator configuration',
  'config missing issuer': 'erasure.py:739 operator configuration (one per missing key)',
  "config issuer does not match the deployment's Guardian config": 'erasure.py:754 operator configuration',
  "config public_key_files do not match the deployment's Guardian config": 'erasure.py:756 operator configuration',
  'signed order file (--order-file) or order_dir required': 'erasure.py:780 operator arguments',
  'order request_id shape': 'erasure.py:773 (_uuid of --order) operator arguments',
  'order file must be a regular file of the caller, mode 0600 or 0400, 1..65536 bytes': 'erasure.py:200-209 host file mode',
  'order_dir must be an existing directory (not a symlink)': 'erasure.py:221-223 host layout',
  'CAS directory': 'erasure.py:401,869 host layout',
  'retention policy': 'erasure.py:404 operator configuration',
  "connection session_user must be relaybrain_erasure, got 'x'": 'erasure.py:765 host logins (free text)',
  'conninfo must not carry a password; use --password-file': 'erasure.py:691 operator arguments',
  'receipt output path refused': 'erasure.py:794-823 host layout',
  'unknown erasure request': 'erasure.py:449 internal journal read',
  'compaction refused: 1 snapshot(s) ...': 'erasure.py:157,512 horizon wait (free text with xids and pids)',
  'statistics rewrite before the erasure is closed': 'erasure.py:658 a later operator act, not this order',
  '<database message>': 'erasure.py:619,644 sqlstate pass-through (free text)',
};
const { validateDescriptor } = require('../utils/serviceDescriptor');
const { buildOpenApiSpec } = require('../openapi/spec');

const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
const MIGRATION_189 = path.join(__dirname, '..', 'migrations', '189_knowledge_note_erase_target.sql');
const vocabularyOf = (file: string): string[] => {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
  return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
};

/** A query double: records every statement, answers one inserted row. */
function recordingClient(rows: unknown[] = [{ jti: 'x' }]) {
  const statements: Array<{ text: string; params?: unknown[] }> = [];
  return { statements, query: async (text: string, params?: unknown[]) => { statements.push({ text, params }); return { rows }; } };
}

const SOURCE = '3f0b7c5e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const APPROVAL = '0f0e0d0c-0b0a-4908-8706-050403020100';
const REF = 'note/café-\u{1F600}- ';
const REF_SHA = crypto.createHash('sha256').update(REF, 'utf8').digest('hex');

describe('test 1: census rows (the target is in every list that binds it)', () => {
  it('is an IN, built, stored-session target whose migration 189 vocabulary is CHANGE_TARGET_TYPES', () => {
    expect(CHANGE_TARGET_TYPES).toContain(NOTE_ERASE_TARGET);
    expect(BUILT_TARGET_TYPES).toContain(NOTE_ERASE_TARGET);
    expect(STORED_SESSION_TARGETS).toContain(NOTE_ERASE_TARGET);
    // 189 restated the vocabulary through knowledge.note_erase; the next restating
    // migration (190, DD-7) adds knowledge.document_erase after it and nothing else.
    const post189Targets = new Set([
      'knowledge.document_erase',
      // D1 Option A2 (E945, migration 198): restated after 190.
      'connector.object_cap',
      // Wave 10 F8 (E944, migration 200): restated after 198.
      'gateway.installation_bind',
      'gateway.venue_override',
      'gateway.venue_bind',
      'identity.platform_link_revoke',
      // CodeMap v2 RM-1b (E961(b), migration 202): restated after 200.
      'knowledge.repository_rebuild',
      // F9 Tool Registry Slice 1 (E1053, migration 207): restated after 202.
      'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set',
      // F8 v1.1 (E1116, migration 215): restated after 202; 216 unions both.
      'gateway.broker_audience',
      'gateway.watchdog_override',
      // SD-C1 (E1298, migration 219): restated after 216.
      'task.connector_selection',
      'service.selectability_share',
      // Execution Options v3.8 X5 (E1368/E1369, migration 228): restated after 219.
      'task.execution_settings',
      // F7-QUOTA S2 (card 5908f92c, migration 232): restated after 228.
      'principal.quota',
      // Runner identity S1 (card 7ad3f3f0, migration 234): restated after 232.
      'connector.invoker_disclosure',
    ]);
    expect(vocabularyOf(MIGRATION_189)).toEqual(CHANGE_TARGET_TYPES.filter((type: string) => !post189Targets.has(type)));
    expect(fs.readFileSync(path.join(__dirname, '..', 'migrations', 'RESERVED'), 'utf8')).toMatch(/^189\s+\S*c1694c88/m);
  });

  it('is unrendered on the CLI hand-off (decided on the dashboard only) and documented for MCP', () => {
    expect(UNRENDERED_CHANGE_TARGET_TYPES).toContain(NOTE_ERASE_TARGET);
    expect(RENDERABLE_CHANGE_TARGET_TYPES).not.toContain(NOTE_ERASE_TARGET);
    expect(approvalRenderable({ kind: 'change', change: { targetType: NOTE_ERASE_TARGET } }))
      .toEqual({ ok: false, kind: `change:${NOTE_ERASE_TARGET}` });
    expect(fs.readFileSync(path.join(ROOT_DIR, 'docs', 'mcp.md'), 'utf8')).toContain('knowledge.note_erase');
  });

  it('the human-act catalogue: the request has no direct door, and recording the receipt is a not-fileable operator act', () => {
    const rows = [...HUMAN_ACT_CATALOGUE, ...HUMAN_ACT_THIRTY_CATALOGUE];
    // Row 1, request-only: no catalogue row is a direct door for the target.
    expect(rows.filter((row: any) => row.targetType === NOTE_ERASE_TARGET)).toEqual([]);
    expect(getChangeTargetDefinition(NOTE_ERASE_TARGET).actIds).toEqual([]);
    // Row 2, the receipt: on the session route, not fileable by nature.
    const receipt = rows.filter((row: any) => row.route === '/approvals/:id/erasure-receipt');
    expect(receipt).toHaveLength(1);
    expect(receipt[0]).toMatchObject({ method: 'POST', path: 'not_by_nature', code: 'SESSION_ONLY', status: 403 });
    expect(receipt[0].targetType).toBeUndefined();
    expect(validateHumanActCatalogue(receipt).errors).toEqual([]);
  });

  it('declares the ratified decider posture in the table, after a reset too', () => {
    const check = () => {
      const def = getChangeTargetDefinition(NOTE_ERASE_TARGET);
      expect({
        family: def.family, filerTier: def.filerTier, tier: def.decider.tier, requiredScopes: def.decider.requiredScopes,
        objectAction: def.decider.objectAction ?? null, storedSession: def.storedSession, objectType: def.objectType,
        narrowable: def.narrowableFields, mode: def.selfDecision.mode, caseC: def.selfDecision.caseC,
      }).toEqual({
        family: 'knowledge', filerTier: 'user', tier: 'account', requiredScopes: ['knowledge-contents:write'],
        objectAction: null, storedSession: true, objectType: 'service',
        narrowable: [], mode: 'account_owner_or_admin', caseC: 'none',
      });
      expect(typeof def.deciderAccount).toBe('function');
      expect(typeof def.selfDecision.liftCaseA).toBe('function');
      expect(typeof def.resolve).toBe('function');
      expect(typeof def.apply).toBe('function');
    };
    check();
    resetChangeTargetTableForTests();
    check();
    expect(changeDecidersRule(NOTE_ERASE_TARGET)).toBe(
      'Only the Account this change is about, signed in to the dashboard, with step-up. Neither root nor an administrator decides it for that Account.');
  });
});

describe('test 4: E752 direct-door parity (no route erases a note directly)', () => {
  it('the route census finds no erase or delete door for a note: the only erasure path is the receipt route', () => {
    const openApiSpec = buildOpenApiSpec() as { paths: Record<string, unknown> };
    const paths = Object.keys(openApiSpec.paths ?? {});
    const erasing = paths.filter((p) => /eras/i.test(p));
    expect(erasing).toEqual(['/approvals/{id}/erasure-receipt']);
    const noteDoors = paths.filter((p) => /knowledge-(writes|contents|notes)/.test(p));
    for (const p of noteDoors) {
      expect({ p, delete: Boolean((openApiSpec.paths[p] as Record<string, unknown>).delete) }).toEqual({ p, delete: false });
    }
  });
});

describe('test 6: revert refusal (the target is never reverted)', () => {
  it('is absent from both revert lists, admits keep only, and a forced revertOne throws', async () => {
    expect(CHANGE_DATE_REVERT_TARGETS).not.toContain(NOTE_ERASE_TARGET);
    expect(CHANGE_TASK_REVERT_TARGETS).not.toContain(NOTE_ERASE_TARGET);
    expect(lifetimeOptions(NOTE_ERASE_TARGET)).toEqual(['keep']);
    const context = { targetType: NOTE_ERASE_TARGET, related: { taskId: null, phaseId: null }, expiresAt: null };
    expect(() => parseChangeLifetime({ choice: 'until-date', revertAt: new Date(Date.now() + 86_400_000).toISOString() }, context, 'decider'))
      .toThrow(/admits the lifetime keep/);
    await expect((changeRevertService as any).revertOne(recordingClient(), { id: APPROVAL, target_type: NOTE_ERASE_TARGET },
      { path: 'revert', reason: 'probe', where: {} }, { handle: 'unit', authMethod: 'system' }))
      .rejects.toThrow(/is not reverted by this service/);
  });
});

describe('the descriptor block that declares native note erasure', () => {
  const v2 = (extra: Record<string, unknown>) => ({
    options: [],
    knowledgeSource: {
      classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2,
      compartment_mode: 'dynamic-opaque', categories: ['notes:note'], ...extra,
    },
  });
  it('accepts exactly {protocol_version: 1, kinds: [note]} on a v2 block (or, DD-7, [note, document]) and refuses anything else', () => {
    expect(validateDescriptor(v2({ erasure: { protocol_version: 1, kinds: ['note'] } })).knowledgeSource.erasure)
      .toEqual({ protocol_version: 1, kinds: ['note'] });
    for (const bad of [{ protocol_version: 2, kinds: ['note'] }, { protocol_version: 1, kinds: ['document'] }, { protocol_version: 1 }, true]) {
      expect(() => validateDescriptor(v2({ erasure: bad }))).toThrow(/erasure/);
    }
  });
});

describe('test 5 (pure half): the signed order never leaves through a requester read', () => {
  const token = 'eyJ.planted-signed-order-sentinel.sig';
  it('appliedEffectForRequester removes order.signedOrder for EVERY target and keeps the rest', () => {
    for (const targetType of CHANGE_TARGET_TYPES) {
      const effect = { order: { requestId: APPROVAL, jti: 'j', signedOrder: token }, other: targetType };
      const shown = appliedEffectForRequester(effect);
      expect(JSON.stringify(shown)).not.toContain(token);
      expect(shown).toEqual({ order: { requestId: APPROVAL, jti: 'j' }, other: targetType });
    }
    expect(appliedEffectForRequester(null)).toBeNull();
    expect(appliedEffectForRequester({ plain: 1 })).toEqual({ plain: 1 });
  });

  it("an administrator filer's status read withholds the owner, the compartment and the first commit", () => {
    const before = { sourceId: SOURCE, refSha256: REF_SHA, ownerAccountId: 'o', compartment: 'c', firstCommitAt: 't', filingArm: 'administrator' };
    expect(noteEraseBeforeForRequester(NOTE_ERASE_TARGET, before)).toEqual({ sourceId: SOURCE, refSha256: REF_SHA, filingArm: 'administrator' });
    expect(noteEraseBeforeForRequester(NOTE_ERASE_TARGET, { ...before, filingArm: 'owner' })).toEqual({ ...before, filingArm: 'owner' });
    const fields = {
      targetType: NOTE_ERASE_TARGET, targetId: SOURCE, targetObjects: null, granteeType: null, granteePrincipalId: null, granteeHandle: null,
      reason: 'r', spec: { type: NOTE_ERASE_TARGET, before, requested: { erase: true, refSha256: REF_SHA }, approved: null, diff: null },
      requestedLifetime: null, revertAt: null, revertedAt: null, appliedAt: null,
      appliedEffect: { order: { signedOrder: token, exp: 1 } }, deciderStanding: null,
      scopeProjectIds: [], scopeReportIds: [], scopeGroupIds: [], relatedTaskId: null, relatedPhaseId: null,
    };
    const view = changeRequesterView(fields);
    expect(Object.keys(view.before as object).sort()).toEqual(['filingArm', 'refSha256', 'sourceId']);
    expect(JSON.stringify(view)).not.toContain(token);
    const record = changeRecordForRequester({ decidedByPrincipalId: 'x', change: fields });
    expect(Object.keys(record.change.spec.before).sort()).toEqual(['filingArm', 'refSha256', 'sourceId']);
    expect(JSON.stringify(record)).not.toContain(token);
    const events = changeEventsForRequester([{ id: 1, actorPrincipalId: 'me', metadata: { targetType: NOTE_ERASE_TARGET, before } }], 'me');
    expect(Object.keys(events[0].metadata.before).sort()).toEqual(['filingArm', 'refSha256', 'sourceId']);
  });
});

describe('test 11 (pure half): the one producer of a signed order', () => {
  const issuer = 'https://board.example.test/api';
  beforeEach(() => resetKnowledgeAssertionKeysetCache());

  it('THE ONE-PRODUCER GUARD: a call without the decide-issued apply context, with a hand-built one, with the context of another target type or with a spent one is refused and records no nonce', async () => {
    const client = recordingClient();
    const refused = { code: 'ERASURE_ORDER_WITHOUT_APPLY_CONTEXT' };
    await expect(signKnowledgeErasureOrder({ applyContext: { targetType: NOTE_ERASE_TARGET, approvalId: APPROVAL, client } as any, issuer, sourceId: SOURCE, refSha256: REF_SHA }))
      .rejects.toMatchObject(refused);
    await expect(signKnowledgeErasureOrder({ applyContext: undefined as any, issuer, sourceId: SOURCE, refSha256: REF_SHA }))
      .rejects.toMatchObject(refused);
    const other = issueKnowledgeErasureApplyContext({ targetType: 'knowledge.unknown_erase', approvalId: APPROVAL, client });
    await expect(signKnowledgeErasureOrder({ applyContext: other, issuer, sourceId: SOURCE, refSha256: REF_SHA }))
      .rejects.toMatchObject(refused);
    expect(client.statements).toEqual([]);
    // One decision signs at most one order: a context is spent by its first signing.
    const spentClient = recordingClient();
    const context = issueKnowledgeErasureApplyContext({ targetType: NOTE_ERASE_TARGET, approvalId: APPROVAL, client: spentClient });
    await signKnowledgeErasureOrder({ applyContext: context, issuer, sourceId: SOURCE, refSha256: REF_SHA });
    await expect(signKnowledgeErasureOrder({ applyContext: context, issuer, sourceId: SOURCE, refSha256: REF_SHA })).rejects.toMatchObject(refused);
    expect(spentClient.statements).toHaveLength(1);
  });

  it('signs exactly the ruled claim set under its own type, verifiable against the published keyset, 7 days, the nonce on the context client', async () => {
    const client = recordingClient();
    const context = issueKnowledgeErasureApplyContext({ targetType: NOTE_ERASE_TARGET, approvalId: APPROVAL, client });
    const signed = await signKnowledgeErasureOrder({ applyContext: context, issuer, sourceId: SOURCE, refSha256: REF_SHA });
    const [h, c, s] = signed.token.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(c, 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: 'EdDSA', typ: ERASURE_ORDER_TYP, kid: 'ne-unit' });
    expect(ERASURE_ORDER_TYP).toBe('rh-knowledge-erasure-order+jwt');
    expect([ASSERTION_TYP, WRITE_ASSERTION_TYP]).not.toContain(ERASURE_ORDER_TYP);
    expect(Object.keys(claims)).toEqual([...ERASURE_ORDER_CLAIMS]);
    expect(claims).toMatchObject({ iss: issuer, act: 'relayhall-core', aud: SOURCE, src: SOURCE, rid: APPROVAL, rsh: REF_SHA });
    expect(claims.src).toBe(claims.aud);
    expect(claims.nbf).toBe(claims.iat - 10);
    expect(claims.exp - claims.iat).toBe(7 * 24 * 60 * 60);
    expect(ERASURE_ORDER_LIFETIME_SECONDS).toBe(604_800);
    expect(claims.jti).toMatch(/^[A-Za-z0-9_-]{24}$/);
    const jwk = knowledgeAssertionJwks().keys.find((k: any) => k.kid === header.kid);
    expect(crypto.verify(null, Buffer.from(`${h}.${c}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'))).toBe(true);
    expect(client.statements).toHaveLength(1);
    expect(client.statements[0].text).toMatch(/INSERT INTO knowledge_assertion_jti/);
    expect(client.statements[0].params).toEqual([claims.jti, new Date(claims.exp * 1000).toISOString(), SOURCE]);
  });

  it('THE KEY-ID GUARD: an active key id outside [A-Za-z0-9._-]{1,64} is refused at signing and at decide, recording nothing', async () => {
    const saved = { keys: process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS, active: process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY };
    const der = (ASSERTION_KEY.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');
    try {
      for (const bad of ['bad kid', 'kid/../x', 'k'.repeat(65), 'kïd']) {
        process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ [bad]: der });
        process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = bad;
        resetKnowledgeAssertionKeysetCache();
        const client = recordingClient();
        const context = issueKnowledgeErasureApplyContext({ targetType: NOTE_ERASE_TARGET, approvalId: APPROVAL, client });
        await expect(signKnowledgeErasureOrder({ applyContext: context, issuer, sourceId: SOURCE, refSha256: REF_SHA }))
          .rejects.toMatchObject({ code: 'ERASURE_ORDER_KID_INVALID' });
        const decideClient = recordingClient();
        const decideContext = issueKnowledgeErasureApplyContext({ targetType: NOTE_ERASE_TARGET, approvalId: APPROVAL, client: decideClient });
        await expect(applyNoteEraseTarget(decideClient, { id: APPROVAL, target_id: SOURCE, change_spec: {} }, { refSha256: REF_SHA },
          { deciderRequest: { assertionIssuer: issuer }, erasureApplyContext: decideContext }, { handle: 'unit', authMethod: 'system' }))
          .rejects.toMatchObject({ status: 503, code: 'ERASURE_ORDER_KID_INVALID' });
        expect({ bad, sign: client.statements, decide: decideClient.statements }).toEqual({ bad, sign: [], decide: [] });
      }
      // The boundary: 64 characters of the allowed set sign.
      const good = `a.b_c-${'9'.repeat(58)}`;
      process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({ [good]: der });
      process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = good;
      resetKnowledgeAssertionKeysetCache();
      const client = recordingClient();
      const context = issueKnowledgeErasureApplyContext({ targetType: NOTE_ERASE_TARGET, approvalId: APPROVAL, client });
      expect((await signKnowledgeErasureOrder({ applyContext: context, issuer, sourceId: SOURCE, refSha256: REF_SHA })).kid).toBe(good);
    } finally {
      process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = saved.keys;
      process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = saved.active;
      resetKnowledgeAssertionKeysetCache();
    }
  });

  it('with the keyset unset it refuses before recording anything', async () => {
    const saved = process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS;
    delete process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS;
    resetKnowledgeAssertionKeysetCache();
    try {
      const client = recordingClient();
      const context = issueKnowledgeErasureApplyContext({ targetType: NOTE_ERASE_TARGET, approvalId: APPROVAL, client });
      await expect(signKnowledgeErasureOrder({ applyContext: context, issuer, sourceId: SOURCE, refSha256: REF_SHA }))
        .rejects.toMatchObject({ code: 'KNOWLEDGE_ASSERTION_KEYSET_MISSING' });
      expect(client.statements).toEqual([]);
    } finally {
      process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = saved;
      resetKnowledgeAssertionKeysetCache();
    }
  });
});

describe("test 8 (pure half): the receipt back, against the source executor's own canonical form", () => {
  // Computed by CPython 3 json.dumps(receipt, sort_keys=True, separators=(',', ':')), hashlib.sha256 and uuid.uuid5.
  const RECEIPT = {
    version: 1, deployment: 'dep-1', request: APPROVAL, ref: REF, zeta: [true, null, -0, 12345678901],
    'école': 'x\u007f\u0001"\\/', A: { b: 2, a: 1 }, retained_shared: { objects: 0, cas: 2 },
    closed_at: '2026-11-09T12:00:00.123456+00:00', backups: { retention_days: 30, deadline: '2026-12-09T12:00:00+00:00' },
    wal: { archive_deadline: null }, commitments: ['ab'.repeat(32)],
  };
  const PYTHON_CANONICAL = '{"A":{"a":1,"b":2},"backups":{"deadline":"2026-12-09T12:00:00+00:00","retention_days":30},"closed_at":"2026-11-09T12:00:00.123456+00:00","commitments":["abababababababababababababababababababababababababababababababab"],"deployment":"dep-1","ref":"note/caf\\u00e9-\\ud83d\\ude00-\\u2028","request":"0f0e0d0c-0b0a-4908-8706-050403020100","retained_shared":{"cas":2,"objects":0},"version":1,"wal":{"archive_deadline":null},"zeta":[true,null,0,12345678901],"\\u00e9cole":"x\\u007f\\u0001\\"\\\\/"}';
  const PYTHON_SHA = '18eeadafcef0ccd6582ca1abcb6da4331ec317b7a453b50e32677ed6ef17eec9';
  const PYTHON_RECEIPT_ID = '1bdf1735-4d95-5e6d-8413-f0b974701445';
  const ORDER = { requestId: APPROVAL, sourceId: SOURCE, refSha256: REF_SHA, kid: 'ne-unit', jti: 'order-jti-0123456789ab' };
  const envelope = (over: Record<string, unknown> = {}) => ({
    ok: true, receipt_id: PYTHON_RECEIPT_ID, receipt_sha256: PYTHON_SHA, request_id: APPROVAL, source: SOURCE, ref_sha256: REF_SHA,
    receipt: RECEIPT, order_kid: ORDER.kid, order_jti: ORDER.jti, additional_residuals: [GOVERNOR_PROPOSAL_TITLES_RESIDUAL], ...over,
  });

  it('the canonical form, its sha256 and the receipt id match CPython byte for byte (non-ASCII, astral, controls, DEL)', () => {
    expect(REF_SHA).toBe('6495cf08efec5e1af0fbbebc812dd303bea753732c22f21a4af2976e18c945a2');
    expect(pythonCanonicalJson(RECEIPT)).toBe(PYTHON_CANONICAL);
    expect(crypto.createHash('sha256').update(PYTHON_CANONICAL, 'utf8').digest('hex')).toBe(PYTHON_SHA);
    expect(receiptIdOf('dep-1', APPROVAL, PYTHON_SHA)).toBe(PYTHON_RECEIPT_ID);
    expect(() => pythonCanonicalJson({ fraction: 1.5 })).toThrow();
  });

  it('a good envelope keeps only the kept fields: no raw ref, no digest list', () => {
    const kept = verifyNoteEraseReceipt(envelope(), ORDER);
    expect(kept).toEqual({
      receiptId: PYTHON_RECEIPT_ID, receiptSha256: PYTHON_SHA, closedAt: '2026-11-09T12:00:00.123456+00:00',
      backupDeadline: '2026-12-09T12:00:00+00:00', walArchiveDeadline: null, retainedShared: true,
      additionalResiduals: [GOVERNOR_PROPOSAL_TITLES_RESIDUAL],
    });
    expect(JSON.stringify(kept)).not.toContain('note/');
    expect(JSON.stringify(kept)).not.toContain('ab'.repeat(32));
  });

  const MISMATCHES: Array<[Record<string, unknown>, string]> = [
      [{ request_id: '11111111-1111-4111-8111-111111111111' }, 'RECEIPT_REQUEST_MISMATCH'],
      [{ source: '22222222-2222-4222-8222-222222222222' }, 'RECEIPT_SOURCE_MISMATCH'],
      [{ ref_sha256: 'cd'.repeat(32) }, 'RECEIPT_REF_MISMATCH'],
      [{ receipt: { ...RECEIPT, ref: 'note/another' } }, 'RECEIPT_REF_MISMATCH'],
      [{ receipt_sha256: 'ef'.repeat(32) }, 'RECEIPT_SHA256_MISMATCH'],
      [{ receipt: { ...RECEIPT, version: 2 } }, 'RECEIPT_SHA256_MISMATCH'],
      [{ order_jti: 'another-jti-0123456789' }, 'RECEIPT_ORDER_JTI_MISMATCH'],
      [{ order_kid: 'another-kid' }, 'RECEIPT_ORDER_KID_MISMATCH'],
      [{ receipt_id: '00000000-0000-5000-8000-000000000000' }, 'RECEIPT_ID_MISMATCH'],
      [{ additional_residuals: [] }, 'RECEIPT_RESIDUAL_MISSING'],
      [{ additional_residuals: undefined }, 'RECEIPT_RESIDUAL_MISSING'],
  ];
  it.each(MISMATCHES.map(([over, code], i) => [`m${i + 1} ${Object.keys(over).join(',')} -> ${code}`, over, code]))(
    'refuses a mismatch by name: %s', (_label, over, code) => {
      let caught: any = null;
      try { verifyNoteEraseReceipt(envelope(over as Record<string, unknown>), ORDER); } catch (e) { caught = e; }
      expect(caught?.code).toBe(code);
    });

  it('a refusal back is one code of the closed list; free text is refused', () => {
    for (const code of NOTE_ERASE_REFUSAL_CODES) {
      expect(verifyNoteEraseRefusal({ request_id: APPROVAL, refused: code }, ORDER)).toEqual({ code });
    }
    expect(NOTE_ERASE_REFUSAL_CODES).toEqual(expect.arrayContaining(['order unsigned', 'order expired', 'order key unknown', 'unknown reference']));
    for (const bad of [{ request_id: APPROVAL, refused: 'the operator says no' }, { request_id: APPROVAL, refused: 'order expired', note: 'x' },
      { request_id: '11111111-1111-4111-8111-111111111111', refused: 'order expired' }]) {
      expect(() => verifyNoteEraseRefusal(bad, ORDER)).toThrow();
    }
  });
});

describe('B1: the recordable refusal codes are the executor\'s own literals, byte for byte', () => {
  it('NOTE_ERASE_REFUSAL_CODES is exactly the fixture of the executor\'s order and run refusals', () => {
    expect([...NOTE_ERASE_REFUSAL_CODES].sort()).toEqual(Object.keys(RELAYBRAIN_RECORDABLE_REFUSALS).sort());
    expect(new Set(NOTE_ERASE_REFUSAL_CODES).size).toBe(NOTE_ERASE_REFUSAL_CODES.length);
  });
  it('each recordable literal is accepted as a refusal back; each non-recordable string is refused', () => {
    const order = { requestId: APPROVAL };
    for (const code of Object.keys(RELAYBRAIN_RECORDABLE_REFUSALS)) {
      let answer: unknown;
      try { answer = verifyNoteEraseRefusal({ request_id: APPROVAL, refused: code }, order); } catch (e) { answer = { refusedWith: (e as any)?.code }; }
      expect({ code, answer }).toEqual({ code, answer: { code } });
    }
    for (const text of [...Object.keys(RELAYBRAIN_NOT_RECORDABLE), 'erasure needs a tombstoned head']) {
      let caught: any = null;
      try { verifyNoteEraseRefusal({ request_id: APPROVAL, refused: text }, order); } catch (e) { caught = e; }
      expect({ text, code: caught?.code }).toEqual({ text, code: 'RECEIPT_REFUSAL_CODE' });
    }
  });
});

describe('B2 (pure half): what the request page reads of the order', () => {
  const now = Math.floor(Date.now() / 1000);
  it('carries the last refusal code, the expiry, the kept receipt fields (never retainedShared), the codes and the holder flag', () => {
    const view = noteEraseView({
      order: { exp: now + 60, signedOrder: 'x.y.z' },
      orderRefusals: [{ code: 'order signature' }, { code: 'order request_id mismatch' }],
    }, { mayHandleOrder: true });
    expect(view).toMatchObject({ orderState: 'refused', refusalCode: 'order request_id mismatch', receipt: null, mayHandleOrder: true });
    expect(view.orderExpiresAt).toBe(new Date((now + 60) * 1000).toISOString());
    expect(view.refusalCodes).toEqual([...NOTE_ERASE_REFUSAL_CODES]);
    expect(JSON.stringify(view)).not.toContain('x.y.z');
    const erased = noteEraseView({ order: { exp: now + 60 }, receipt: {
      receiptId: 'r-1', receiptSha256: 'ab', closedAt: 'c', backupDeadline: 'b', walArchiveDeadline: 'w', retainedShared: true,
      additionalResiduals: [GOVERNOR_PROPOSAL_TITLES_RESIDUAL],
    } });
    expect(erased.receipt).toEqual({ receiptId: 'r-1', closedAt: 'c', backupDeadline: 'b', walArchiveDeadline: 'w' });
    expect(erased).not.toHaveProperty('mayHandleOrder');
    expect(noteEraseView(null)).toMatchObject({ orderState: 'pending', refusalCode: null, orderExpiresAt: null, receipt: null });
  });
});

describe('test 14 (pure half): the residual line and the order state', () => {
  it('lists the three residuals in order, the proposal titles last, as the core\'s own constant', () => {
    expect(NOTE_ERASE_RESIDUAL_LINES.map((line: any) => line.key)).toEqual(['receipt_residuals', 'host_snapshots', GOVERNOR_PROPOSAL_TITLES_RESIDUAL]);
    expect(GOVERNOR_PROPOSAL_TITLES_RESIDUAL).toBe('governor_proposal_titles');
  });
  it('reads the order state at read time: pending, ordered, refused, lapsed, erased', () => {
    const now = 2_000_000_000;
    expect(noteEraseOrderState(null, now)).toBe('pending');
    expect(noteEraseOrderState({ order: { exp: now + 10 } }, now)).toBe('ordered');
    expect(noteEraseOrderState({ order: { exp: now + 10 }, orderRefusals: [{ code: 'order signature' }] }, now)).toBe('refused');
    expect(noteEraseOrderState({ order: { exp: now - 1 } }, now)).toBe('lapsed');
    expect(noteEraseOrderState({ order: { exp: now - 1 }, receipt: { receiptId: 'r' } }, now)).toBe('erased');
  });
});

describe('the kinds never cross (DD-7 review B1/N2, pure half)', () => {
  it("a note order's envelope carrying a document_verification is refused; the note keeps its order state words", () => {
    const order = { requestId: APPROVAL, sourceId: SOURCE, refSha256: REF_SHA, kid: 'ne-unit', jti: 'j'.repeat(24) };
    const receipt = { version: 1, deployment: 'dep', request: APPROVAL, ref: REF, closed_at: 'c' };
    const sha = crypto.createHash('sha256').update(pythonCanonicalJson(receipt), 'utf8').digest('hex');
    const envelope = {
      ok: true, receipt_id: receiptIdOf('dep', APPROVAL, sha), receipt_sha256: sha, request_id: APPROVAL, source: SOURCE,
      ref_sha256: REF_SHA, receipt, order_kid: order.kid, order_jti: order.jti, additional_residuals: [GOVERNOR_PROPOSAL_TITLES_RESIDUAL],
    };
    expect(verifyNoteEraseReceipt(envelope, order)).not.toHaveProperty('documentVerification');
    let code: string | null = null;
    try {
      verifyNoteEraseReceipt({ ...envelope, document_verification: { status: 'verified', basis: 'none', failures: [] } }, order);
    } catch (e: any) { code = e.code; }
    expect(code).toBe('RECEIPT_SHAPE');
    expect(noteEraseOrderState({ order: { exp: 1 }, receipt: { receiptId: 'r' } }, 2)).toBe('erased');
  });
});
