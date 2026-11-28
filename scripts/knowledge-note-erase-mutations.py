#!/usr/bin/env python3
"""Mutation drill for the knowledge.note_erase change-request target (note erase
design v1.4, section 8: every guard has a named mutant that is red on its own).

Each control below edits literal anchors in a disposable copy of the tree and
runs the target's two suites, the live one against a REAL disposable
PostgreSQL through the production router and the MCP ingress:

  backend/src/__tests__/knowledgeNoteEraseTargetLive.test.ts  (filing, deciding, the order, the receipt, the owner told)
  backend/src/__tests__/knowledgeNoteErase.test.ts            (census rows, the one producer, the canonical receipt, residuals)

Two controls (DD-7 review N2) drop the guards that keep a note erase off a
document: the handle-kind refusal and the note owner proof's document filter.

A control is RED when exactly its declared tests failed, each at an expect();
MISS otherwise; INCONCLUSIVE (exit status 3) when the run measured nothing
(a compile error, a timeout, an unreachable database). The source tree is never
edited: its bytes are fingerprinted before and after.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/knowledge-note-erase-mutations.py --output-dir /tmp/note-erase-drill
  python3 scripts/knowledge-note-erase-mutations.py --describe   # checks every anchor, no database
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
LIVE = 'src/__tests__/knowledgeNoteEraseTargetLive.test.ts'
UNIT = 'src/__tests__/knowledgeNoteErase.test.ts'
SUITES = [LIVE, UNIT]
FAMILY = 'backend/src/services/KnowledgeNoteEraseChangeTargets.ts'
TABLE = 'backend/src/utils/changeTargetTable.ts'
TARGETS = 'backend/src/utils/changeTargets.ts'
SIGNER = 'backend/src/services/KnowledgeAssertionSigner.ts'
CHANGES = 'backend/src/services/ChangeRequestService.ts'
MIGRATION = 'backend/src/migrations/189_knowledge_note_erase_target.sql'

L2 = 'test 2: who files (the owner arm and the administrator arm) '
L3 = 'test 3: who decides (only the owner Account, on its own stored session, with step-up) '
L7 = "test 7: self-decision (the owner decides its own request; the lift is this target's alone) "
LO = 'tests 4, 5, 8, 11 and 14: the order, the receipt, and what never leaks '
L9 = 'test 9: one open request per note '
U1 = 'test 1: census rows (the target is in every list that binds it) '
U5 = 'test 5 (pure half): the signed order never leaves through a requester read '
U11 = 'test 11 (pure half): the one producer of a signed order '
L10 = 'test 10: the owner is told when an administrator files '
U8 = "test 8 (pure half): the receipt back, against the source executor's own canonical form "
UB1 = "B1: the recordable refusal codes are the executor's own literals, byte for byte "
LX = 'the kinds never cross (DD-7 review N2): a note erase never reaches a document '

# Each control: (name, [(file, anchor, replacement)], declared failing tests as (describe prefix, test title prefix)).
CONTROLS = [
    ("the administrator arm drops its object check (authorizedIds(..., 'admin'))", [
        (FAMILY, "  return (await authorizationRepository.authorizedIds(filer, 'service', [sourceId], 'admin')).has(sourceId);\n",
         "  void sourceId;\n  return true;\n"),
    ], [(L2, 'an administrator Connector WITHOUT admin reach')]),
    ('the administrator arm drops the services:admin scope', [
        (FAMILY, "  if (!scopesSatisfy(filer.scopes, 'services:admin' as never)) return false;\n", ''),
    ], [(L2, 'an administrator Connector WITH admin reach but WITHOUT services:admin')]),
    ("the decider hook returns the filer's chain-root Account", [
        (FAMILY, "  const note = await approvalNote(q, String(row.id));\n  const owner = await noteEraseOwnerAccount(q, note.sourceId, note.refSha256);\n"
                 "  return owner ? owner.ownerAccountId : null;\n",
         "  const filer = (await q.query(`WITH RECURSIVE up(id, parent) AS (SELECT p.id, p.parent_principal_id FROM principals p JOIN approvals a"
         " ON a.requester_principal_id = p.id WHERE a.id = $1 UNION ALL SELECT p.id, p.parent_principal_id FROM principals p JOIN up ON p.id = up.parent)"
         " SELECT id::text AS id FROM up WHERE parent IS NULL`, [String(row.id)])).rows[0];\n  void approvalNote;\n  return filer ? String(filer.id).toLowerCase() : null;\n"),
    ], [
        (L10, "a Decision item waits on the owner, content-free on a bearer; nobody else sees it; the Timeline shows the filing"),
        (L3, "an owner session lacking knowledge-contents:write is refused DECIDER_CEILING_EXCEEDED"),
        (L3, "the administrator who filed is refused"),
        (L7, "an administrator files and the owner decides (no self case, filedBy administrator)"),
        (L9, "a second filing is refused while one is pending and while its order is unexpired and unrun; accepted once the order lapsed"),
        (LO, "test 11: with the keyset unset the decide is refused and writes nothing"),
        (LO, "test 14: the residual line is on the request page before the run, and the order state is ordered"),
        (LO, "test 4 + 11: the decide signs one order, dials nothing and calls no write door; the order verifies against the published keyset"),
        (LO, "test 5: no audit row, event, change_spec, applied_effect or order claim holds the reason, a raw ref, a handle or the digest list"),
        (LO, "test 5: the signed order is in no requester read, no event and no audit row; only the session point read returns it"),
        (LO, "test 5: the receipt's retainedShared is in no requester read (REST and MCP status, /approvals, the hub) for an administrator Connector or the owner's Connector; the decider reads it"),
        (LO, "test 8 + 14: a good envelope (non-ASCII inside) stores only the kept fields, the residual constant, and no body is kept anywhere"),
        (LO, "test 8: who may record, the step-up, and each mismatch refused"),
    ]),
    ('the decider hook returns null', [
        (FAMILY, "  const note = await approvalNote(q, String(row.id));\n  const owner = await noteEraseOwnerAccount(q, note.sourceId, note.refSha256);\n"
                 "  return owner ? owner.ownerAccountId : null;\n",
         "  void approvalNote;\n  void q;\n  void row;\n  return null;\n"),
    ], [
        (L10, "a Decision item waits on the owner, content-free on a bearer; nobody else sees it; the Timeline shows the filing"),
        (L3, "an owner session lacking knowledge-contents:write is refused DECIDER_CEILING_EXCEEDED"),
        (L3, "the owner on its stored session with step-up decides (the positive case)"),
        (L7, "an administrator files and the owner decides (no self case, filedBy administrator)"),
        (L7, "the owner files and decides its own request (filedBy owner)"),
        (L7, "the owner's Connector files and the owner decides (filedBy owner_connector)"),
        (L9, "a second filing is refused while one is pending and while its order is unexpired and unrun; accepted once the order lapsed"),
        (LO, "test 11: with the keyset unset the decide is refused and writes nothing"),
        (LO, "test 14: the residual line is on the request page before the run, and the order state is ordered"),
        (LO, "test 4 + 11: the decide signs one order, dials nothing and calls no write door; the order verifies against the published keyset"),
        (LO, "test 5: no audit row, event, change_spec, applied_effect or order claim holds the reason, a raw ref, a handle or the digest list"),
        (LO, "test 5: the signed order is in no requester read, no event and no audit row; only the session point read returns it"),
        (LO, "test 5: the receipt's retainedShared is in no requester read (REST and MCP status, /approvals, the hub) for an administrator Connector or the owner's Connector; the decider reads it"),
        (LO, "test 8 + 14: a good envelope (non-ASCII inside) stores only the kept fields, the residual constant, and no body is kept anywhere"),
        (LO, "test 8: who may record, the step-up, and each mismatch refused"),
    ]),
    ('the stored-session guard is dropped (the target no longer needs a stored login session)', [
        (TABLE, "      requiredScopes: ['knowledge-contents:write'],\n    },\n    storedSession: true,\n    objectType: 'service',\n    fields: ['refSha256', 'handle'],",
         "      requiredScopes: ['knowledge-contents:write'],\n    },\n    storedSession: false,\n    objectType: 'service',\n    fields: ['refSha256', 'handle'],"),
        (FAMILY, "      requiredScopes: ['knowledge-contents:write'],\n    },\n    storedSession: true,",
         "      requiredScopes: ['knowledge-contents:write'],\n    },\n    storedSession: false,"),
        (TARGETS, "  // Note erase design v1.4 (E785 Q1 = B): the owner Account decides on its own stored login session.\n  KNOWLEDGE_NOTE_ERASE_TARGET,\n", ''),
    ], [
        (U1, "declares the ratified decider posture in the table, after a reset too"),
        (U1, "is an IN, built, stored-session target whose migration 189 vocabulary is CHANGE_TARGET_TYPES"),
        (L3, "the owner on a dashboard token (no stored login session) is refused DECIDER_SESSION_KIND"),
    ]),
    ('the decider scope guard is dropped (knowledge-contents:write)', [
        (TABLE, "      tier: 'account',\n      // The owner's nearest direct act on the note is the write door (retire, edit).\n      requiredScopes: ['knowledge-contents:write'],\n",
         "      tier: 'account',\n"),
        (FAMILY, "      tier: 'account',\n      requiredScopes: ['knowledge-contents:write'],\n", "      tier: 'account',\n"),
    ], [
        (U1, "declares the ratified decider posture in the table, after a reset too"),
        (L3, "an owner session lacking knowledge-contents:write is refused DECIDER_CEILING_EXCEEDED"),
    ]),
    ("the owner's self-decision lift is dropped", [
        (FAMILY, '      liftCaseA: noteEraseOwnerLift,\n', ''),
    ], [
        (U1, "declares the ratified decider posture in the table, after a reset too"),
        (L3, "the owner on its stored session with step-up decides (the positive case)"),
        (L7, "the owner files and decides its own request (filedBy owner)"),
        (L7, "the owner's Connector files and the owner decides (filedBy owner_connector)"),
        (LO, "test 5: the signed order is in no requester read, no event and no audit row; only the session point read returns it"),
        (LO, "test 5: the receipt's retainedShared is in no requester read (REST and MCP status, /approvals, the hub) for an administrator Connector or the owner's Connector; the decider reads it"),
    ]),
    ("the signer's first statement (the one-producer predicate) is dropped", [
        (SIGNER, "  if (!isKnowledgeErasureApplyContext(input.applyContext) || !KNOWLEDGE_ERASURE_ORDER_TARGETS.includes(input.applyContext.targetType)) {\n",
         "  if (false && (!isKnowledgeErasureApplyContext(input.applyContext) || !KNOWLEDGE_ERASURE_ORDER_TARGETS.includes(input.applyContext.targetType))) {\n"),
    ], [
        (U11, "THE ONE-PRODUCER GUARD: a call without the decide-issued apply context, with a hand-built one, with the context of another target type or with a spent one is refused and records no nonce"),
    ]),
    ("a requester's read keeps the signed order", [
        (CHANGES, '  return withoutRetainedShared(withoutSignedOrder(effect));\n}\n', '  return withoutRetainedShared(effect);\n}\n'),
    ], [
        (U5, "an administrator filer's status read withholds the owner, the compartment and the first commit"),
        (U5, "appliedEffectForRequester removes order.signedOrder for EVERY target and keeps the rest"),
        (LO, "test 5: the signed order is in no requester read, no event and no audit row; only the session point read returns it"),
    ]),
    ("a requester's read keeps the receipt's retainedShared flag", [
        (CHANGES, '  return withoutRetainedShared(withoutSignedOrder(effect));\n}\n', '  return withoutSignedOrder(effect);\n}\n'),
    ], [
        (LO, "test 5: the receipt's retainedShared is in no requester read (REST and MCP status, /approvals, the hub) for an administrator Connector or the owner's Connector; the decider reads it"),
    ]),
    ("the decision's ledger carries the signed order", [
        (CHANGES, '      before: spec.before ?? {}, after: decision.after, approved, effect: decision.effect, lifetime,\n',
         '      before: spec.before ?? {}, after: decision.after, approved, effect: storedEffect, lifetime,\n'),
    ], [
        (LO, "test 5: the signed order is in no requester read, no event and no audit row; only the session point read returns it"),
    ]),
    ('a second request for the same note is filed while one is open', [
        (FAMILY, '  const open = await openNoteEraseRequest(pool, sourceId, refSha256);\n', '  const open = null as string | null;\n  void openNoteEraseRequest;\n'),
        (FAMILY, '  if (await openNoteEraseRequest(client, source, sha)) throw noteErasePending();\n', '  void source; void sha; void noteErasePending;\n'),
    ], [
        (L9, "a second filing is refused while one is pending and while its order is unexpired and unrun; accepted once the order lapsed"),
        (L9, "two concurrent filings by two filers on one note"),
    ]),
    ('the filing transaction takes no lock and does not check again (two concurrent filers race)', [
        (CHANGES, '          await lockNoteEraseFiling(client, filing.targetId, filing.requested.refSha256);\n', '          void lockNoteEraseFiling;\n'),
    ], [
        (L9, "two concurrent filings by two filers on one note"),
    ]),
    ("the order signer accepts an active key id outside [A-Za-z0-9._-]{1,64}", [
        (SIGNER, '  if (!ERASURE_ORDER_KID.test(activeKeyId)) {\n', '  if (false && !ERASURE_ORDER_KID.test(activeKeyId)) {\n'),
    ], [
        (U11, "THE KEY-ID GUARD"),
    ]),
    ("a recordable refusal code drifts from the executor's literal (the shortened tombstone text)", [
        (FAMILY, "  'erasure needs a tombstoned head: retire the live note first', 'unknown reference',",
         "  'erasure needs a tombstoned head', 'unknown reference',"),
    ], [
        (UB1, "NOTE_ERASE_REFUSAL_CODES is exactly the fixture"),
        (UB1, "each recordable literal is accepted as a refusal back"),
        (LO, "test 8: who may record, the step-up, and each mismatch refused"),
    ]),
    ("an administrator filer's status read keeps the owner, compartment and first commit", [
        (FAMILY, '  for (const field of NOTE_ERASE_ADMIN_WITHHELD) delete out[field];\n', '  void NOTE_ERASE_ADMIN_WITHHELD;\n'),
    ], [
        (L2, "the administrator filer's status read carries no ownerAccountId, compartment or firstCommitAt (REST and MCP)"),
        (U5, "an administrator filer's status read withholds the owner, the compartment and the first commit"),
    ]),
    ('two Accounts in the write audit still prove an owner', [
        (FAMILY, "  if (accounts.size !== 1 || accounts.has('')) return null;\n", "  if (accounts.has('')) return null;\n"),
    ], [
        (L2, "a ref sha whose write audit names two Accounts is 404; a commit_unverified write proves the owner"),
    ]),
    ('a raw ref is not refused by name', [
        (FAMILY, "  if (Object.prototype.hasOwnProperty.call(change, 'ref')) {\n", "  if (false && Object.prototype.hasOwnProperty.call(change, 'ref')) {\n"),
    ], [
        (L2, "a raw ref is 422 RAW_REF_REFUSED"),
    ]),
    ("a handle of another source is accepted", [
        (FAMILY, '  if (payload.v !== 2 || lower(String(payload.s)) !== sourceId) {\n', '  if (payload.v !== 2 || (false && lower(String(payload.s)) !== sourceId)) {\n'),
    ], [
        (L2, "a handle of another source is refused"),
    ]),
    ('the receipt is stored without its governor_proposal_titles residual', [
        (FAMILY, '  if (missingResidual !== undefined) {\n',
         '  if (false) {\n'),
    ], [
        (U8, "refuses a mismatch by name: m10 additional_residuals -> RECEIPT_RESIDUAL_MISSING"),
        (U8, "refuses a mismatch by name: m11 additional_residuals -> RECEIPT_RESIDUAL_MISSING"),
        (LO, "test 8 + 14: a good envelope (non-ASCII inside) stores only the kept fields, the residual constant, and no body is kept anywhere"),
        (LO, "test 8: who may record, the step-up, and each mismatch refused"),
    ]),
    ("the receipt's order nonce is not checked", [
        (FAMILY, "  if (e.order_jti !== order.jti) throw receiptRefusal(", "  if (false) throw receiptRefusal("),
    ], [
        (U8, "refuses a mismatch by name: m7 order_jti -> RECEIPT_ORDER_JTI_MISMATCH"),
        (LO, "test 8 + 14: a good envelope (non-ASCII inside) stores only the kept fields, the residual constant, and no body is kept anywhere"),
        (LO, "test 8: who may record, the step-up, and each mismatch refused"),
    ]),
    ("the receipt's sha256 is not checked against the canonical receipt", [
        (FAMILY, "  if (e.receipt_sha256 !== sha) throw receiptRefusal(", "  if (false) throw receiptRefusal("),
    ], [
        (U8, "refuses a mismatch by name: m5 receipt_sha256 -> RECEIPT_SHA256_MISMATCH"),
        (U8, "refuses a mismatch by name: m6 receipt -> RECEIPT_SHA256_MISMATCH"),
        (LO, "test 8 + 14: a good envelope (non-ASCII inside) stores only the kept fields, the residual constant, and no body is kept anywhere"),
        (LO, "test 8: who may record, the step-up, and each mismatch refused"),
    ]),
    # DD-7 review N2: the two guards that keep notes and documents apart, measured by the note suites themselves.
    ('the kinds cross by handle: a note erase takes a handle of a document or of its derived text', [
        (FAMILY, "  if (noun === 'note' && (DOCUMENT_REF.test(", "  if (false && noun === 'note' && (DOCUMENT_REF.test("),
    ], [
        (LX, 'a handle of a document or of its derived text is refused NOTE_HANDLE_IS_DOCUMENT'),
    ]),
    ("the kinds cross by owner proof: the note owner proof also reads document commits", [
        (FAMILY, "        AND ${kind === 'document' ? documentCommit : `NOT ${documentCommit}`}\n",
         # $3 stays bound: an unused parameter is a database error, not a measurement.
         "        AND ${kind === 'document' ? documentCommit : `(${documentCommit} OR NOT ${documentCommit})`}\n"),
    ], [
        (LX, "the owner's DOCUMENT commit is 404 as a note"),
    ]),
    ('migration 189 drops the new target type from the CHECK', [
        (MIGRATION, "      'personality.rows', 'identity_provider.policy',\n      'knowledge.note_erase'));\n",
         "      'personality.rows', 'identity_provider.policy'));\n"),
    ], [
        (U1, "is an IN, built, stored-session target whose migration 189 vocabulary is CHANGE_TARGET_TYPES"),
    ]),
]

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')
NOT_MEASURED = (
    ('a hook or test outlived its budget', r'Exceeded timeout|Test timed out|Hook timed out'),
    ('the source did not compile', r'TS\d{4}'),
    ('a syntax error', r'SyntaxError'),
    ('the suite did not load', r'Test suite failed to run'),
    ('the database was unreachable', r'ECONNREFUSED'),
)
SUITE_RUN_TIMEOUT_SECONDS = 1200
INCONCLUSIVE_EXIT = 3


def once(text, anchor, replacement):
    count = text.count(anchor)
    if count != 1:
        raise SystemExit(f'anchor matched {count} times, expected 1: {anchor[:100]!r}')
    return text.replace(anchor, replacement, 1)


def fingerprints(tree):
    found = {}
    for path in tree.rglob('*'):
        relative = path.relative_to(tree)
        if path.is_file() and not any(part in IGNORED for part in relative.parts) and not path.name.endswith('.log'):
            found[str(relative)] = hashlib.sha256(path.read_bytes()).hexdigest()
    return found


def require_disposable_database():
    url = urlparse(os.environ.get('RELAYHALL_TEST_DB_URL', ''))
    name = unquote(url.path.lstrip('/'))
    local = url.hostname in ('127.0.0.1', 'localhost', '::1') and re.search('test|contract|fixture', name)
    ci = os.environ.get('CI') == 'true' and url.hostname == 'postgres' and name == 'relayhall_ci'
    if url.scheme not in ('postgres', 'postgresql') or name in ('relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod') \
            or not (local or ci):
        raise SystemExit('RELAYHALL_TEST_DB_URL must name a disposable local test database')


def run_suites(copy, out, label):
    report = out / f'{label}.json'
    timed_out = False
    with (out / f'{label}.log').open('w') as log:
        try:
            code = subprocess.run(
                ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
                 '--runTestsByPath', *SUITES, '--json', f'--outputFile={report}'],
                cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=SUITE_RUN_TIMEOUT_SECONDS).returncode
        except subprocess.TimeoutExpired:
            code, timed_out = None, True
    result = json.loads(report.read_text()) if report.exists() else {}
    backend = os.path.realpath(copy / 'backend')
    tests = [dict(a, fullName=a['fullName'].strip(), suite=os.path.relpath(os.path.realpath(f.get('name', '')), backend))
             for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = re.sub(r'\x1b\[[0-9;]*m', '', ' '.join(str(f.get('message', '')) for f in result.get('testResults', [])))
    return code, tests, suite_messages, timed_out


def at_assertion(test):
    return 'expect(' in re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(test.get('failureMessages', [])))


def verdict(code, tests, names, must_fail, suite_messages, timed_out):
    failing = [t for t in tests if t['status'] == 'failed']
    messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(m for t in failing for m in t.get('failureMessages', [])))
    if timed_out:
        return 'INCONCLUSIVE', f'the runner exceeded {SUITE_RUN_TIMEOUT_SECONDS} s'
    if not tests:
        return 'INCONCLUSIVE', 'no structured assertions: the suites wrote no JSON'
    if {t['fullName'] for t in tests} != names:
        return 'INCONCLUSIVE', 'the suites did not run the tests the baseline ran'
    for reason, pattern in NOT_MEASURED:
        if re.search(pattern, messages + suite_messages):
            return 'INCONCLUSIVE', reason
    thrown = [t for t in failing if not at_assertion(t)]
    if thrown:
        return 'INCONCLUSIVE', f'{len(thrown)} test(s) failed by a thrown error, not an assertion'
    failed = {t['fullName'] for t in failing}
    if code != 0 and failed == must_fail:
        return 'RED', 'exactly the declared tests failed, each at an assertion'
    if not failed:
        return 'MISS', 'no test failed'
    return 'MISS', f'{len(failed & must_fail)} of {len(must_fail)} declared and {len(failed - must_fail)} undeclared tests failed'


def inconclusive(what, reason):
    print(f'INCONCLUSIVE {what}: {reason}', flush=True)
    raise SystemExit(INCONCLUSIVE_EXIT)


def resolve(declared, names):
    out = set()
    for prefix, ident in declared:
        hits = [n for n in names if n.startswith(prefix + ident)]
        if len(hits) != 1:
            raise SystemExit(f'declared test {prefix + ident!r} matched {len(hits)} tests')
        out.add(hits[0])
    return out


def apply(copy, edits):
    originals = {}
    for path, anchor, replacement in edits:
        target = copy / path
        if path not in originals:
            originals[path] = target.read_text(encoding='utf-8')
        target.write_text(once(target.read_text(encoding='utf-8'), anchor, replacement), encoding='utf-8')
    return originals


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for name, edits, _ in CONTROLS:
        texts = {}
        for path, anchor, replacement in edits:
            texts[path] = once(texts.get(path, (ROOT / path).read_text(encoding='utf-8')), anchor, replacement)
    declared_sets = [tuple(sorted(c[2])) for c in CONTROLS]
    if len(set(declared_sets)) != len(declared_sets):
        raise SystemExit('two controls declare the same set of tests')
    if args.describe:
        print(json.dumps([{'control': c[0], 'files': sorted({e[0] for e in c[1]}),
                           'mustFail': [p + i for p, i in c[2]]} for c in CONTROLS], indent=2))
        return

    require_disposable_database()
    if not (ROOT / 'backend' / 'node_modules').is_dir():
        raise SystemExit('backend/node_modules is missing: run npm ci in backend/ first')
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='note-erase-drill-'))
    receipts = []
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        code, tests, suite_messages, timed_out = run_suites(copy, out, 'baseline')
        state, reason = verdict(code, tests, {t['fullName'] for t in tests}, set(), suite_messages, timed_out)
        if state == 'INCONCLUSIVE':
            inconclusive('baseline', reason)
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        if {t['suite'] for t in tests} != set(SUITES):
            raise SystemExit('the baseline did not run exactly the two suites')
        names = {t['fullName'] for t in tests}
        for index, (name, edits, declared) in enumerate(CONTROLS, start=1):
            must_fail = resolve(declared, names)
            originals = apply(copy, edits)
            try:
                code, tests, suite_messages, timed_out = run_suites(copy, out, f'control-{index}')
            finally:
                for path, text in originals.items():
                    (copy / path).write_text(text, encoding='utf-8')
            restored = all((copy / path).read_text(encoding='utf-8') == text for path, text in originals.items())
            failed = {t['fullName'] for t in tests if t['status'] == 'failed'}
            state, reason = verdict(code, tests, names, must_fail, suite_messages, timed_out)
            receipts.append({'control': name, 'files': sorted(originals), 'mustFail': sorted(must_fail), 'failed': sorted(failed),
                             'red': state == 'RED', 'verdict': state, 'reason': reason, 'restored': restored})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if state == 'RED' else state} {name} -> {len(failed)} failed ({reason})", flush=True)
            if not restored:
                raise SystemExit(f'the mutated file was not restored after control {index}')
            if state == 'INCONCLUSIVE':
                inconclusive(f'control {index} ({name})', reason)
            if state != 'RED':
                for title in sorted(failed ^ must_fail):
                    print(f"   {'undeclared' if title in failed else 'missing'}: {title}", flush=True)
                raise SystemExit(f'control did not fail at its declared assertions: {name}')
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == fingerprints(ROOT), 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
