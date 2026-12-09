/**
 * THE `knowledge.document_erase` TARGET — the parts that need no database
 * (document door design v1.2 section 10, owner ruling E536; card DD-7). The
 * live suite `knowledgeDocumentEraseTargetLive.test.ts` measures filing,
 * deciding, the order and the receipt through the production router on a real
 * PostgreSQL.
 *
 * Both sides of every census are derived from definitions (the target table,
 * the migration file, the descriptor validator), never from a hand-written
 * count.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const ASSERTION_KEY = crypto.generateKeyPairSync('ed25519');
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_KEYS = JSON.stringify({
  'de-unit': (ASSERTION_KEY.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
});
process.env.RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY = 'de-unit';
process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ 'dh-unit': crypto.randomBytes(32).toString('base64') });
process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'dh-unit';

/* eslint-disable @typescript-eslint/no-var-requires */
const {
  BUILT_TARGET_TYPES, CHANGE_TARGET_TYPES, STORED_SESSION_TARGETS, getChangeTargetDefinition, resetChangeTargetTableForTests,
} = require('../utils/changeTargets');
const { UNRENDERED_CHANGE_TARGET_TYPES, RENDERABLE_CHANGE_TARGET_TYPES } = require('../utils/cliHandoffActs');
const { CHANGE_DATE_REVERT_TARGETS, CHANGE_TASK_REVERT_TARGETS } = require('../services/ChangeRevertService');
const { lifetimeOptions } = require('../services/ChangeLifetime');
const {
  changeRecordForErasureViewer, changeRequesterView, changeEventsForRequester,
} = require('../services/ChangeRequestService');
const { resetKnowledgeAssertionKeysetCache, signKnowledgeErasureOrder } = require('../services/KnowledgeAssertionSigner');
const { issueKnowledgeErasureApplyContext } = require('../services/KnowledgeErasureApplyContext');
const { sealKnowledgeHandle } = require('../services/KnowledgeHandleSealer');
const { normalizeKnowledgeFilter } = require('../services/KnowledgeV2');
const {
  DOCUMENT_INTENT_MARKERS, GOVERNOR_PROPOSAL_TITLES_RESIDUAL, NOTE_ERASE_REFUSAL_CODES, NOTE_ERASE_TARGET,
  erasureKindSpecFor, noteEraseBeforeForRequester, noteEraseOwnerAccount, refShaOfErasureChange, verifyNoteEraseReceipt, verifyNoteEraseRefusal,
  pythonCanonicalJson, receiptIdOf, noteEraseOrderState,
  DOCUMENT_VERIFICATION_STATUSES, DOCUMENT_VERIFICATION_BASES, DOCUMENT_VERIFICATION_FAILURES,
} = require('../services/KnowledgeNoteEraseChangeTargets');
const {
  DOCUMENT_ERASE_ADDITIONAL_RESIDUALS, DOCUMENT_ERASE_BYTES_REMOVED, DOCUMENT_ERASE_BYTES_RETAINED, DOCUMENT_ERASE_REFUSAL_CODES,
  DOCUMENT_ERASE_RESIDUAL_LINES, DOCUMENT_ERASE_STATEMENT, DOCUMENT_ERASE_TARGET, GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL,
  declaresDocumentErasure, documentEraseView,
} = require('../services/KnowledgeDocumentEraseChangeTargets');
const {
  DOCUMENT_PROPOSAL_CREATE_MARKER, DOCUMENT_PROPOSAL_RELEASE_MARKER, DOCUMENT_PROPOSAL_RETIRE_MARKER,
} = require('../services/KnowledgeWriteAuditService');
const { validateDescriptor } = require('../utils/serviceDescriptor');

/**
 * FIXTURE — every string the source's erasure executor prints as
 * `{"ok": false, "refused": <code>}` about a DOCUMENT order or its run, copied
 * byte for byte from RelayBrain at 66c91455 (DD-7 round 2,
 * `src/relaybrain/foundation/postgres/erasure.py` and
 * `src/relaybrain/security.py`). A drift on either side is a red test here.
 * The post-erasure commitment check is not a refusal at 66c91455: it is the
 * envelope's `document_verification` (RELAYBRAIN_DOCUMENT_VERIFICATION below).
 */
const RELAYBRAIN_DOCUMENT_RECORDABLE_REFUSALS: Record<string, string> = {
  'order unsigned': 'security.py:64,89,93; erasure.py:278-302,352,717,950',
  'order type': 'security.py:94',
  'order key unknown': 'security.py:97',
  'order signature': 'security.py:95,104,112',
  'order issuer': 'security.py:106',
  'order audience': 'security.py:108',
  'order claims': 'security.py:110-123',
  'order source mismatch': 'security.py:117',
  'order not yet valid': 'security.py:125',
  'order expired': 'security.py:65,82; erasure.py:744',
  'erasure needs a tombstoned head: retire the live document first': 'erasure.py:766',
  'erasure targets the original document, never its derived .text head': 'erasure.py:760',
  'unknown document reference': 'erasure.py:764',
  'unknown reference': 'erasure.py:755',
  'order ref_sha256 does not match ref': 'erasure.py:334,758',
  'order ref_sha256 does not match existing request': 'erasure.py:724',
  'order request_id mismatch': 'erasure.py:962',
};

/**
 * FIXTURE — the closed sets of a document envelope's `document_verification`
 * at RelayBrain 66c91455 (`erasure.py` `_verify_document_commitments`,
 * :791-824, and its callers in `execute_order`, :727, :732, :781). The CLI
 * exits 4 (EXIT_VERIFICATION_WARNING, :143) when the status is 'failed'.
 */
const RELAYBRAIN_DOCUMENT_VERIFICATION = {
  statuses: { verified: 'erasure.py:824', failed: 'erasure.py:824' },
  bases: { 'before-erasure': 'erasure.py:732,781', 'before-resume': 'erasure.py:732', none: 'erasure.py:727' },
  failures: {
    'document row missing': 'erasure.py:802',
    'document row not marked erased': 'erasure.py:807',
    'document metadata not cleared': 'erasure.py:810',
    'byte_length commitment lost': 'erasure.py:813',
    'quarantine commitments not preserved': 'erasure.py:816',
    'baseline unavailable': 'erasure.py:819',
    // erasure.py:823 `column + ' changed'` over PRESERVED_DOCUMENT_COMMITMENTS (:123-124).
    'byte_length changed': 'erasure.py:123,823',
    'released_sha256 changed': 'erasure.py:123,823',
    'derived_ref changed': 'erasure.py:123,823',
    'derived_sha256 changed': 'erasure.py:123,823',
    'digestion_state changed': 'erasure.py:123,823',
    'quarantine_sha256 changed': 'erasure.py:124,823',
    'quarantine_length changed': 'erasure.py:124,823',
  },
} as const;

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const MIGRATION_190 = path.join(MIGRATIONS, '190_knowledge_document_erase_target.sql');
const MIGRATION_198 = path.join(MIGRATIONS, '198_connector_object_cap_target.sql');
const MIGRATION_200 = path.join(MIGRATIONS, '200_gateway_change_targets.sql');
// CodeMap v2 RM-1b (E961(b)): 202 restates 200's vocabulary plus knowledge.repository_rebuild; it is now the newest.
const MIGRATION_202 = path.join(MIGRATIONS, '202_codemap_cq2_cq3_contract.sql');
const MIGRATION_207 = path.join(MIGRATIONS, '207_tool_registry.sql');
const MIGRATION_215 = path.join(MIGRATIONS, '215_f8_messaging_gateway_completion.sql');
const MIGRATION_216 = path.join(MIGRATIONS, '216_rc_approvals_target_type_union.sql');
const MIGRATION_219 = path.join(MIGRATIONS, '219_connector_selectability.sql');
const MIGRATION_228 = path.join(MIGRATIONS, '228_execution_setting_change_requests.sql');
// F7-QUOTA S2 (card 5908f92c): 232 restates 228's vocabulary plus principal.quota; it is now the newest.
const MIGRATION_232 = path.join(MIGRATIONS, '232_principal_quota_overrides.sql');
// Runner identity S1 (card 7ad3f3f0) - reserved slot 234 (233 held in RESERVED): connector.invoker_disclosure appended.
const MIGRATION_234 = path.join(MIGRATIONS, '234_invoker_provenance_and_disclosure.sql');
const vocabularyOf = (file: string): string[] => {
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('ADD CONSTRAINT approvals_target_type_check');
  return [...text.slice(start, text.indexOf('));', start)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
};

/** A query double that records every statement and answers the given rows. */
function recordingClient(rows: unknown[] = [{ jti: 'x' }]) {
  const statements: Array<{ text: string; params?: unknown[] }> = [];
  return { statements, query: async (text: string, params?: unknown[]) => { statements.push({ text, params }); return { rows }; } };
}

const SOURCE = '3f0b7c5e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const APPROVAL = '0f0e0d0c-0b0a-4908-8706-050403020100';
const DOC_REF = `doc/${'ab12'.repeat(8)}`;
const DOC_SHA = crypto.createHash('sha256').update(DOC_REF, 'utf8').digest('hex');

describe('DD-7 census rows: the target is in every list that binds it', () => {
  it('is a built, stored-session target whose migration 190 vocabulary is CHANGE_TARGET_TYPES, reserved by number', () => {
    expect(CHANGE_TARGET_TYPES).toContain(DOCUMENT_ERASE_TARGET);
    expect(BUILT_TARGET_TYPES).toContain(DOCUMENT_ERASE_TARGET);
    expect(STORED_SESSION_TARGETS).toContain(DOCUMENT_ERASE_TARGET);
    expect(vocabularyOf(MIGRATION_198)).toEqual([...vocabularyOf(MIGRATION_190), 'connector.object_cap']);
    expect(vocabularyOf(MIGRATION_234)).toEqual([...CHANGE_TARGET_TYPES]);
    expect(vocabularyOf(MIGRATION_234)).toEqual([...vocabularyOf(MIGRATION_232), 'connector.invoker_disclosure']);
    expect(vocabularyOf(MIGRATION_232)).toEqual([...vocabularyOf(MIGRATION_228), 'principal.quota']);
    expect(vocabularyOf(MIGRATION_228)).toEqual([...vocabularyOf(MIGRATION_219), 'task.execution_settings']);
    expect(vocabularyOf(MIGRATION_219)).toEqual([...vocabularyOf(MIGRATION_216), 'task.connector_selection', 'service.selectability_share']);
    expect(vocabularyOf(MIGRATION_216)).toEqual([...vocabularyOf(MIGRATION_207), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(MIGRATION_207)).toEqual([...vocabularyOf(MIGRATION_202), 'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set']);
    expect(vocabularyOf(MIGRATION_215)).toEqual([...vocabularyOf(MIGRATION_202), 'gateway.broker_audience', 'gateway.watchdog_override']);
    expect(vocabularyOf(MIGRATION_202)).toEqual([...vocabularyOf(MIGRATION_200), 'knowledge.repository_rebuild']);
    expect(vocabularyOf(MIGRATION_200)).toEqual([
      ...vocabularyOf(MIGRATION_198),
      'gateway.installation_bind',
      'gateway.venue_override',
      'gateway.venue_bind',
      'identity.platform_link_revoke',
    ]);
    // 190 restates 189 in full, in 189's order, plus the one new type.
    expect(vocabularyOf(MIGRATION_190)).toEqual([...vocabularyOf(path.join(MIGRATIONS, '189_knowledge_note_erase_target.sql')), DOCUMENT_ERASE_TARGET]);
    expect(fs.readFileSync(path.join(MIGRATIONS, 'RESERVED'), 'utf8')).toMatch(/^190\s+\S*7caff884/m);
  });

  it('is unrendered on the CLI hand-off, never reverted, and keeps only', () => {
    expect(UNRENDERED_CHANGE_TARGET_TYPES).toContain(DOCUMENT_ERASE_TARGET);
    expect(RENDERABLE_CHANGE_TARGET_TYPES).not.toContain(DOCUMENT_ERASE_TARGET);
    expect(CHANGE_DATE_REVERT_TARGETS).not.toContain(DOCUMENT_ERASE_TARGET);
    expect(CHANGE_TASK_REVERT_TARGETS).not.toContain(DOCUMENT_ERASE_TARGET);
    expect(lifetimeOptions(DOCUMENT_ERASE_TARGET)).toEqual(['keep']);
  });

  it('declares the decider posture: the owner Account alone, with knowledge-documents:write (E789), after a reset too', () => {
    const check = () => {
      const def = getChangeTargetDefinition(DOCUMENT_ERASE_TARGET);
      expect({
        family: def.family, filerTier: def.filerTier, tier: def.decider.tier, requiredScopes: def.decider.requiredScopes,
        storedSession: def.storedSession, objectType: def.objectType, narrowable: def.narrowableFields,
        mode: def.selfDecision.mode, caseC: def.selfDecision.caseC, actIds: def.actIds, fields: def.fields,
      }).toEqual({
        family: 'knowledge', filerTier: 'user', tier: 'account', requiredScopes: ['knowledge-documents:write'],
        storedSession: true, objectType: 'service', narrowable: [], mode: 'account_owner_or_admin', caseC: 'none',
        actIds: [], fields: ['refSha256', 'handle'],
      });
      for (const hook of [def.deciderAccount, def.selfDecision.liftCaseA, def.resolve, def.apply, def.stale]) expect(typeof hook).toBe('function');
    };
    check();
    resetChangeTargetTableForTests();
    check();
  });
});

describe('DD-7: the descriptor accepts document erasure before any source announces it', () => {
  const v2 = (extra: Record<string, unknown>) => ({
    options: [],
    knowledgeSource: {
      classes: [{ key: 'notes', content: 'docs' }], compartments: [], protocol_version: 2,
      compartment_mode: 'dynamic-opaque', categories: ['notes:note'], ...extra,
    },
  });
  it("accepts kinds ['note'] and ['note', 'document'] exactly and refuses every other shape", () => {
    expect(validateDescriptor(v2({ erasure: { protocol_version: 1, kinds: ['note'] } })).knowledgeSource.erasure)
      .toEqual({ protocol_version: 1, kinds: ['note'] });
    // RelayBrain's own declaration at 66c91455 (native.py:222 DOCUMENT_ERASURE_DECLARATION).
    expect(validateDescriptor(v2({ erasure: { protocol_version: 1, kinds: ['note', 'document'] } })).knowledgeSource.erasure)
      .toEqual({ protocol_version: 1, kinds: ['note', 'document'] });
    for (const bad of [
      { protocol_version: 1, kinds: ['document'] }, { protocol_version: 1, kinds: ['document', 'note'] },
      { protocol_version: 1, kinds: ['note', 'document', 'document'] }, { protocol_version: 1, kinds: ['note', 'attachment'] },
      { protocol_version: 2, kinds: ['note', 'document'] }, { protocol_version: 1, kinds: ['note', 'document'], extra: true },
    ]) {
      expect(() => validateDescriptor(v2({ erasure: bad }))).toThrow(/erasure|Unknown field 'extra'/);
    }
  });
  it('a document erasure is fileable only on a source whose descriptor declares it', () => {
    const block = (kinds: string[]) => ({ knowledgeSource: { erasure: { protocol_version: 1, kinds } } });
    expect(declaresDocumentErasure(block(['note', 'document']))).toBe(true);
    expect(declaresDocumentErasure(block(['note']))).toBe(false);
    expect(declaresDocumentErasure(null)).toBe(false);
  });
});

describe('DD-7: the request names an ORIGINAL document', () => {
  const seal = (ref: string, sourceId = SOURCE) =>
    sealKnowledgeHandle({ s: sourceId, dv: 1, c: crypto.randomUUID(), r: ref, f: normalizeKnowledgeFilter(['docs']) });
  const codeOf = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e: any) { return e.code; } };
  it('a handle of an original document yields its ref sha; its derived text, a note and a raw ref are refused', () => {
    expect(refShaOfErasureChange({ handle: seal(DOC_REF) }, SOURCE, DOCUMENT_ERASE_TARGET, 'document')).toBe(DOC_SHA);
    expect(refShaOfErasureChange({ refSha256: DOC_SHA }, SOURCE, DOCUMENT_ERASE_TARGET, 'document')).toBe(DOC_SHA);
    expect(codeOf(() => refShaOfErasureChange({ handle: seal(`${DOC_REF}.text`) }, SOURCE, DOCUMENT_ERASE_TARGET, 'document')))
      .toBe('DOCUMENT_HANDLE_DERIVED');
    expect(codeOf(() => refShaOfErasureChange({ handle: seal(`note/${'0'.repeat(32)}`) }, SOURCE, DOCUMENT_ERASE_TARGET, 'document')))
      .toBe('DOCUMENT_HANDLE_NOT_DOCUMENT');
    expect(codeOf(() => refShaOfErasureChange({ handle: seal(DOC_REF, crypto.randomUUID()) }, SOURCE, DOCUMENT_ERASE_TARGET, 'document')))
      .toBe('DOCUMENT_HANDLE_SOURCE_MISMATCH');
    expect(codeOf(() => refShaOfErasureChange({ ref: DOC_REF }, SOURCE, DOCUMENT_ERASE_TARGET, 'document'))).toBe('RAW_REF_REFUSED');
  });
  it('the note target still takes a note handle, and refuses a handle of a document or of its derived text (review N3)', () => {
    const noteRef = `note/${'1'.repeat(32)}`;
    expect(refShaOfErasureChange({ handle: seal(noteRef) }, SOURCE)).toBe(crypto.createHash('sha256').update(noteRef).digest('hex'));
    expect(codeOf(() => refShaOfErasureChange({ handle: seal(DOC_REF) }, SOURCE))).toBe('NOTE_HANDLE_IS_DOCUMENT');
    expect(codeOf(() => refShaOfErasureChange({ handle: seal(`${DOC_REF}.text`) }, SOURCE))).toBe('NOTE_HANDLE_IS_DOCUMENT');
  });
});

describe('DD-7: the owner proof reads one kind of commit only', () => {
  it('the document markers are the write door\'s own three intent markers', () => {
    expect([...DOCUMENT_INTENT_MARKERS].sort()).toEqual([DOCUMENT_PROPOSAL_CREATE_MARKER, DOCUMENT_PROPOSAL_RETIRE_MARKER, DOCUMENT_PROPOSAL_RELEASE_MARKER].sort());
  });
  it('a document proof requires a document intent row and a note proof excludes one, on the same outcome rows', async () => {
    const doc = recordingClient([]);
    await noteEraseOwnerAccount(doc, SOURCE, DOC_SHA, 'document');
    const note = recordingClient([]);
    await noteEraseOwnerAccount(note, SOURCE, DOC_SHA);
    const [d] = doc.statements; const [n] = note.statements;
    expect(d.params).toEqual([SOURCE, DOC_SHA, [...DOCUMENT_INTENT_MARKERS]]);
    expect(n.params).toEqual(d.params);
    expect(d.text).toMatch(/AND EXISTS \(/);
    expect(d.text).not.toMatch(/NOT EXISTS/);
    expect(n.text).toMatch(/AND NOT EXISTS \(/);
    expect(n.text.replace('NOT EXISTS', 'EXISTS')).toBe(d.text);
  });
});

describe('DD-7: one producer of a signed order admits the document target', () => {
  const issuer = 'https://board.example.test/api';
  beforeEach(() => resetKnowledgeAssertionKeysetCache());
  it('the decide-issued context of a document erase signs the same claim set; any other target is still refused', async () => {
    const client = recordingClient();
    const context = issueKnowledgeErasureApplyContext({ targetType: DOCUMENT_ERASE_TARGET, approvalId: APPROVAL, client });
    const signed = await signKnowledgeErasureOrder({ applyContext: context, issuer, sourceId: SOURCE, refSha256: DOC_SHA });
    expect(Object.keys(signed.claims)).toEqual(['iss', 'act', 'aud', 'rid', 'src', 'rsh', 'iat', 'nbf', 'exp', 'jti']);
    expect(signed.claims).toMatchObject({ rid: APPROVAL, src: SOURCE, aud: SOURCE, rsh: DOC_SHA });
    const other = issueKnowledgeErasureApplyContext({ targetType: 'knowledge.unknown_erase', approvalId: APPROVAL, client });
    await expect(signKnowledgeErasureOrder({ applyContext: other, issuer, sourceId: SOURCE, refSha256: DOC_SHA }))
      .rejects.toMatchObject({ code: 'ERASURE_ORDER_WITHOUT_APPLY_CONTEXT' });
  });
});

describe("DD-7: the receipt back, against the source executor's document envelope", () => {
  const order = { requestId: APPROVAL, sourceId: SOURCE, refSha256: DOC_SHA, kid: 'de-unit', jti: 'j'.repeat(24) };
  const envelope = (over: Record<string, unknown> = {}, retained: Record<string, number> = { objects: 0 }) => {
    const receipt = { version: 1, deployment: 'dep', request: APPROVAL, ref: DOC_REF, closed_at: 'c', retained_shared: retained };
    const sha = crypto.createHash('sha256').update(pythonCanonicalJson(receipt), 'utf8').digest('hex');
    return {
      ok: true, receipt_id: receiptIdOf('dep', APPROVAL, sha), receipt_sha256: sha, request_id: APPROVAL, source: SOURCE,
      ref_sha256: DOC_SHA, receipt, order_kid: order.kid, order_jti: order.jti,
      // RelayBrain 66c91455 erasure.py:153 DOCUMENT_ADDITIONAL_RESIDUALS; :375-376 document_verification.
      additional_residuals: ['governor_proposal_titles', 'governor_document_proposals'],
      document_verification: { status: 'verified', basis: 'before-erasure', failures: [] }, ...over,
    };
  };
  const noteShaped = (over: Record<string, unknown> = {}) => {
    const { document_verification: _drop, ...rest } = envelope(over);
    return rest;
  };
  it('the spec is registered by target type and requires both residual words', () => {
    const spec = erasureKindSpecFor(DOCUMENT_ERASE_TARGET);
    expect(spec).toMatchObject({ kind: 'document', additionalResiduals: [GOVERNOR_PROPOSAL_TITLES_RESIDUAL, GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL] });
    expect(erasureKindSpecFor(NOTE_ERASE_TARGET)).toMatchObject({ kind: 'note', additionalResiduals: [GOVERNOR_PROPOSAL_TITLES_RESIDUAL] });
    expect(erasureKindSpecFor('grant.rows')).toBeNull();
    expect(DOCUMENT_ERASE_ADDITIONAL_RESIDUALS).toEqual(['governor_proposal_titles', 'governor_document_proposals']);
    expect(DOCUMENT_ERASE_RESIDUAL_LINES.map((line: any) => line.key))
      .toEqual(['receipt_residuals', 'host_snapshots', 'governor_proposal_titles', 'governor_document_proposals']);
  });
  it('a document envelope is kept with the document residuals; lacking governor_document_proposals it is refused', () => {
    const kept = verifyNoteEraseReceipt(envelope(), order, DOCUMENT_ERASE_ADDITIONAL_RESIDUALS, 'document');
    expect(kept).toMatchObject({ retainedShared: false, additionalResiduals: [...DOCUMENT_ERASE_ADDITIONAL_RESIDUALS] });
    expect(verifyNoteEraseReceipt(envelope({}, { cas: 1 }), order, DOCUMENT_ERASE_ADDITIONAL_RESIDUALS, 'document').retainedShared).toBe(true);
    expect(() => verifyNoteEraseReceipt(envelope({ additional_residuals: ['governor_proposal_titles'] }), order, DOCUMENT_ERASE_ADDITIONAL_RESIDUALS, 'document'))
      .toThrow(/governor_document_proposals/);
    // The note's own check is unchanged: one residual word is enough for a note.
    expect(() => verifyNoteEraseReceipt(noteShaped({ additional_residuals: ['governor_proposal_titles'] }), order)).not.toThrow();
  });
  it("the closed document_verification lists are exactly the executor's (RelayBrain 66c91455)", () => {
    expect([...DOCUMENT_VERIFICATION_STATUSES].sort()).toEqual(Object.keys(RELAYBRAIN_DOCUMENT_VERIFICATION.statuses).sort());
    expect([...DOCUMENT_VERIFICATION_BASES].sort()).toEqual(Object.keys(RELAYBRAIN_DOCUMENT_VERIFICATION.bases).sort());
    expect([...DOCUMENT_VERIFICATION_FAILURES].sort()).toEqual(Object.keys(RELAYBRAIN_DOCUMENT_VERIFICATION.failures).sort());
    // The post-erasure check is no longer a refusal: none of its words is a recordable code.
    for (const code of DOCUMENT_ERASE_REFUSAL_CODES) expect(code).not.toMatch(/verification|commitment/);
  });
  it('B1: a verified document_verification is kept; the order reads erased', () => {
    const kept = verifyNoteEraseReceipt(envelope(), order, DOCUMENT_ERASE_ADDITIONAL_RESIDUALS, 'document');
    expect(kept.documentVerification).toEqual({ status: 'verified', basis: 'before-erasure', failures: [] });
    expect(noteEraseOrderState({ order: { exp: 1 }, receipt: kept })).toBe('erased');
    for (const basis of ['before-resume', 'none']) {
      expect(verifyNoteEraseReceipt(envelope({ document_verification: { status: 'verified', basis, failures: [] } }), order,
        DOCUMENT_ERASE_ADDITIONAL_RESIDUALS, 'document').documentVerification).toEqual({ status: 'verified', basis, failures: [] });
    }
  });
  it('B1: a FAILED document_verification (the exit-4 envelope) is kept, and never reads as plain erased', () => {
    const failed = { status: 'failed', basis: 'before-erasure', failures: ['byte_length changed', 'digestion_state changed'] };
    const kept = verifyNoteEraseReceipt(envelope({ document_verification: failed }), order, DOCUMENT_ERASE_ADDITIONAL_RESIDUALS, 'document');
    expect(kept.documentVerification).toEqual(failed);
    const effect = { order: { exp: Math.floor(Date.now() / 1000) + 60 }, receipt: kept };
    expect(noteEraseOrderState(effect)).toBe('erased_verification_failed');
    for (const viewer of [undefined, { mayHandleOrder: true }, { mayHandleOrder: true, administrator: true }]) {
      const view = documentEraseView(effect, viewer);
      expect(view.orderState).toBe('erased_verification_failed');
      expect(view.receipt.documentVerification).toEqual(failed);
    }
    // Every absolute failure and a missing baseline are kept as the executor printed them.
    for (const failures of [['document row missing'], ['document row not marked erased', 'document metadata not cleared',
      'byte_length commitment lost', 'quarantine commitments not preserved'], ['baseline unavailable']]) {
      expect(verifyNoteEraseReceipt(envelope({ document_verification: { status: 'failed', basis: 'before-resume', failures } }), order,
        DOCUMENT_ERASE_ADDITIONAL_RESIDUALS, 'document').documentVerification.failures).toEqual(failures);
    }
  });
  it('B1: a document envelope without document_verification is refused by name; a malformed one is refused', () => {
    const codeOf = (env: unknown, kind = 'document'): string | null => {
      try { verifyNoteEraseReceipt(env, order, DOCUMENT_ERASE_ADDITIONAL_RESIDUALS, kind); return null; } catch (e: any) { return e.code; }
    };
    expect(codeOf(noteShaped())).toBe('RECEIPT_DOCUMENT_VERIFICATION_MISSING');
    expect(codeOf(envelope({ document_verification: null }))).toBe('RECEIPT_DOCUMENT_VERIFICATION_MISSING');
    const malformed: unknown[] = [
      'verified', [], { status: 'verified', basis: 'before-erasure' },
      { status: 'verified', basis: 'before-erasure', failures: [], note: 'x' },
      { status: 'ok', basis: 'before-erasure', failures: [] },
      { status: 'verified', basis: 'after-erasure', failures: [] },
      { status: 'failed', basis: 'before-erasure', failures: ['bytes gone'] },
      { status: 'failed', basis: 'before-erasure', failures: ['document commitment verification failed: document row missing'] },
      { status: 'failed', basis: 'before-erasure', failures: [7] },
      { status: 'failed', basis: 'before-erasure', failures: 'byte_length changed' },
      { status: 'failed', basis: 'before-erasure', failures: [] },
      { status: 'verified', basis: 'before-erasure', failures: ['byte_length changed'] },
      { status: 'failed', basis: 'before-erasure', failures: ['byte_length changed', 'byte_length changed'] },
      { status: 'failed', basis: 'before-erasure', failures: ['document row missing', 'byte_length changed'] },
      { status: 'failed', basis: 'none', failures: ['byte_length changed'] },
      { status: 'failed', basis: 'none', failures: ['baseline unavailable'] },
      { status: 'failed', basis: 'before-resume', failures: ['baseline unavailable', 'byte_length changed'] },
    ];
    for (const block of malformed) {
      expect({ block, code: codeOf(envelope({ document_verification: block })) })
        .toEqual({ block, code: 'RECEIPT_DOCUMENT_VERIFICATION_SHAPE' });
    }
    // A note order's envelope keeps its NM D-4 shape: a document_verification there is refused.
    expect(codeOf(envelope(), 'note')).toBe('RECEIPT_SHAPE');
  });
  it('DOCUMENT_ERASE_REFUSAL_CODES is exactly the executor\'s document literals; the note-only literal is not recordable for a document', () => {
    expect([...DOCUMENT_ERASE_REFUSAL_CODES].sort()).toEqual(Object.keys(RELAYBRAIN_DOCUMENT_RECORDABLE_REFUSALS).sort());
    for (const code of DOCUMENT_ERASE_REFUSAL_CODES) {
      expect(verifyNoteEraseRefusal({ request_id: APPROVAL, refused: code }, order, DOCUMENT_ERASE_REFUSAL_CODES)).toEqual({ code });
    }
    expect(() => verifyNoteEraseRefusal({ request_id: APPROVAL, refused: 'erasure needs a tombstoned head: retire the live note first' },
      order, DOCUMENT_ERASE_REFUSAL_CODES)).toThrow(/closed list/);
    // ...and the note's list does not take the document literals.
    expect(NOTE_ERASE_REFUSAL_CODES).not.toContain('erasure needs a tombstoned head: retire the live document first');
  });
});

describe('DD-7 (section 10): the bytes-retained line is root\'s and an administrator\'s only', () => {
  const effect = { order: { exp: Math.floor(Date.now() / 1000) + 60, signedOrder: 'x.y.z' }, receipt: {
    receiptId: 'r-1', receiptSha256: 'ab', closedAt: 'c', backupDeadline: 'b', walArchiveDeadline: 'w', retainedShared: true,
    additionalResiduals: [...DOCUMENT_ERASE_ADDITIONAL_RESIDUALS],
  } };
  it('the requester and the owner read the statement, never bytesStatus; an administrator reads "bytes retained: referenced elsewhere"', () => {
    const requester = documentEraseView(effect);
    const owner = documentEraseView(effect, { mayHandleOrder: true });
    const admin = documentEraseView(effect, { mayHandleOrder: true, administrator: true });
    for (const view of [requester, owner]) {
      expect(view).toMatchObject({ kind: 'document', statement: DOCUMENT_ERASE_STATEMENT, orderState: 'erased' });
      expect(view).not.toHaveProperty('bytesStatus');
      expect(JSON.stringify(view)).not.toContain('retained');
    }
    expect(admin.bytesStatus).toBe(DOCUMENT_ERASE_BYTES_RETAINED);
    expect(documentEraseView({ ...effect, receipt: { ...effect.receipt, retainedShared: false } }, { mayHandleOrder: true, administrator: true }).bytesStatus)
      .toBe(DOCUMENT_ERASE_BYTES_REMOVED);
    expect(documentEraseView(null, { mayHandleOrder: true, administrator: true })).not.toHaveProperty('bytesStatus');
    expect(admin.refusalCodes).toEqual([...DOCUMENT_ERASE_REFUSAL_CODES]);
    expect(admin.residuals.map((line: any) => line.key)).toContain(GOVERNOR_DOCUMENT_PROPOSALS_RESIDUAL);
    expect(DOCUMENT_ERASE_STATEMENT).toContain('no copy remains reachable through this record');
  });
  it('the /approvals record drops retainedShared for every reader but root and an administrator, for this target only', () => {
    const record = { id: APPROVAL, change: { targetType: DOCUMENT_ERASE_TARGET, appliedEffect: effect } };
    const owner = changeRecordForErasureViewer(record, { isRoot: false, administratorOk: false });
    expect(owner.change.appliedEffect.receipt).not.toHaveProperty('retainedShared');
    expect(owner.change.appliedEffect.receipt.receiptId).toBe('r-1');
    expect(changeRecordForErasureViewer(record, { isRoot: false, administratorOk: true })).toBe(record);
    expect(changeRecordForErasureViewer(record, { isRoot: true, administratorOk: false })).toBe(record);
    const noteRecord = { id: APPROVAL, change: { targetType: NOTE_ERASE_TARGET, appliedEffect: effect } };
    expect(changeRecordForErasureViewer(noteRecord, { isRoot: false, administratorOk: false })).toBe(noteRecord);
  });
  it("an administrator filer's status read withholds the owner, the compartment and the first commit, as for a note", () => {
    const before = { sourceId: SOURCE, refSha256: DOC_SHA, ownerAccountId: 'o', compartment: 'c', firstCommitAt: 't', filingArm: 'administrator' };
    expect(noteEraseBeforeForRequester(DOCUMENT_ERASE_TARGET, before)).toEqual({ sourceId: SOURCE, refSha256: DOC_SHA, filingArm: 'administrator' });
    const fields = {
      targetType: DOCUMENT_ERASE_TARGET, targetId: SOURCE, targetObjects: null, granteeType: null, granteePrincipalId: null, granteeHandle: null,
      reason: 'r', spec: { type: DOCUMENT_ERASE_TARGET, before, requested: { erase: true, refSha256: DOC_SHA }, approved: null, diff: null },
      requestedLifetime: null, revertAt: null, revertedAt: null, appliedAt: null, appliedEffect: effect, deciderStanding: null,
      scopeProjectIds: [], scopeReportIds: [], scopeGroupIds: [], relatedTaskId: null, relatedPhaseId: null,
    };
    const view = changeRequesterView(fields);
    expect(Object.keys(view.before as object).sort()).toEqual(['filingArm', 'refSha256', 'sourceId']);
    expect(view.documentErase).toMatchObject({ kind: 'document', statement: DOCUMENT_ERASE_STATEMENT });
    expect(JSON.stringify(view)).not.toContain('retainedShared');
    expect(JSON.stringify(view)).not.toContain('x.y.z');
    const events = changeEventsForRequester([{ id: 1, actorPrincipalId: 'me', metadata: { targetType: DOCUMENT_ERASE_TARGET, before } }], 'me');
    expect(Object.keys(events[0].metadata.before).sort()).toEqual(['filingArm', 'refSha256', 'sourceId']);
  });
});
