#!/usr/bin/env python3
"""Mutation drill for knowledge source registration (card 08792425, member N6;
the default-store design's choice C7, the core half of two-way registration).

Each control below edits ONE literal anchor in a disposable copy of the tree and
runs two backend suites, the live one against a REAL disposable PostgreSQL
through the production routers and the MCP ingress:

  backend/src/__tests__/knowledgeSourceRegistrationLive.test.ts  (routers + stored rows + the dial)
  backend/src/__tests__/knowledgeSourceRegistration.test.ts      (bundle, confirmation, gate, return bundle)

except the audit-order control (the beta.76 fix-forward), which runs only the
deterministic order suite:

  backend/src/__tests__/refusalAuditOrder.test.ts                (the denied row is written before the answer)

The live suite cannot carry that control: with the answer sent first, WHICH of
its audit reads loses the race varies from run to run, so no exact declared set
exists there. The order suite holds the audit write open and records when the
response leaves, so the same tests fail every time.

The controls withdraw one guard each, as the card names them: the step-up
(burned in the act's transaction, bound to the action and the fingerprint);
the session-only gate (every bearer, a root bearer included, refused); the
fingerprint confirmation (checked against the bundle, and recorded in the
audit row); no secret in the return bundle; and each arm of the free-reference
check (round-2 repair): a reference that resolves now, an environment entry
that is the same name after folding, and a reference any Service row records;
and the order of a refused act: its denied audit row is written before the
refusal answers.

D1-d (owner ruling E500) adds four controls on the format /2 certificate,
each run against the unit suite alone: its sha256 compared with the bundle
fingerprint, exactly one PEM block, the endpoint host named, and the validity
dates; and three against the live trust suite
(knowledgeEndpointTrustLive.test.ts): the registration's pin write, the replace
act's step-up burn, and migration 175's pinned-for-life trigger (the suite
re-applies the migration FILE inside a rolled-back probe, so a mutated trigger
is what it meets).

KA-3 (owner ruling E612, the E597 amendment B1 and K-C6) adds eight controls
on the `knowledge.source_configuration` change target, each run against its
live suite alone (knowledgeSourceConfigurationTargetLive.test.ts): the target
decided by a root session only (an operator administrator refused), the
apply's own DECIDER_CEILING_EXCEEDED for a session without root, a secret
field and an endpoint carrying URL credentials refused, every filed "before"
field re-checked at decide (not only the first), every changed field filed
with its before value, the stored-session rule (the break-glass session
refused), and nothing edited at decide.

Each run gets one of three verdicts:
  RED           every test ran, and exactly the declared tests failed, each at
                an expect().
  MISS          every test ran to an assertion, and the failed set is not the
                declared set (none failed, or others did).
  INCONCLUSIVE  the suites did not reach the declared assertions (a timeout, a
                compile error, a suite that did not load, an unreachable
                database, a test that failed by a thrown error). No verdict on
                the control; the drill still fails (exit status 3).
A failure is at an assertion when its message carries `expect(`. Every control
declares a different set, so no two can be satisfied by one assertion. The
source tree is never edited: its bytes are fingerprinted before and after.

The backend dependencies must be installed (`npm ci` in backend/); the copy
links backend/node_modules.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/knowledge-registration-mutations.py --output-dir /tmp/knowledge-registration-drill
  python3 scripts/knowledge-registration-mutations.py --describe   # checks every anchor, no database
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
SUITES = [
    'src/__tests__/knowledgeSourceRegistrationLive.test.ts',
    'src/__tests__/knowledgeSourceRegistration.test.ts',
]
ORDER_SUITE = 'src/__tests__/refusalAuditOrder.test.ts'
UNIT_SUITE = 'src/__tests__/knowledgeSourceRegistration.test.ts'
# D1-d (owner ruling E500): the pinned trust dial and "Replace endpoint certificate", live.
TRUST_SUITE = 'src/__tests__/knowledgeEndpointTrustLive.test.ts'
# KA-3 (owner ruling E612): a knowledge source's configuration as a change request, live.
CONFIGURATION_SUITE = 'src/__tests__/knowledgeSourceConfigurationTargetLive.test.ts'
ALL_SUITES = [*SUITES, ORDER_SUITE, TRUST_SUITE, CONFIGURATION_SUITE]
CONFIGURATION_SERVICE = 'backend/src/services/KnowledgeSourceChangeTargets.ts'
TARGETS = 'backend/src/utils/changeTargets.ts'
TARGET_TABLE = 'backend/src/utils/changeTargetTable.ts'
SERVICE = 'backend/src/services/KnowledgeSourceRegistration.ts'
# D1-d (owner ruling E500): the endpoint certificate reader of format /2.
TRUST = 'backend/src/services/KnowledgeEndpointTrust.ts'
MIGRATION_175 = 'backend/src/migrations/175_knowledge_endpoint_trust.sql'
ROUTE = 'backend/src/routes/knowledgeSourceRegistrations.ts'

LS = '(S) the step-up is bound to the action and the fingerprint '
LG = '(G) the gate refuses every bearer and every non-administrator, audited, nothing written '
LB = '(B) an invalid bundle or an unconfirmed fingerprint is refused by name before any step-up is spent '
LA = '(A) to (L): one registration, end to end '
UG = '(G) the gate is the authentication kind first, then root or an administrator '
UC = '(C) the fingerprint confirmation '
UR = '(R) the return bundle and the state carry public material and names only '
LK = '(K) the derived channel-credential reference must be free '
LO = '(O) the registration act answers a refusal only after its denied audit row is written '
UP = '(P) bundle format /2 carries the endpoint certificate; the core pins exactly the confirmed one '

STEP_UP = {
    LS + 'refuses a missing token with the challenge naming the action and the fingerprint',
    LS + 'refuses a token bound to another action and spends nothing',
    LS + 'refuses a token bound to another fingerprint and spends nothing',
    LS + "refuses a token bound to another Account's and spends nothing",
    LS + 'refuses a spent token on replay',
    LA + '(A) an administrator session registers the source in one act with one audit row',
    # The F14 format /2 bundle case (D-2) asserts its own step-up is spent, so an
    # act that burns nothing reddens it too (measured on the full tier, 21 Nov).
    ('(F14 / D-2) registration bundles between 100 KiB and 300 KiB under the 1 MiB JSON body ceiling '
     'registers an F14 format /2 bundle between 100 KiB and 300 KiB end-to-end and spends its step-up'),
}
SESSION_ONLY = {
    LG + 'a root bearer is refused on the act and on every read',
    LG + 'the legacy API key is refused on the act and on every read',
    UG + 'refuses a root bearer as a non-session',
    UG + 'refuses the legacy API key as a non-session',
}
CONFIRMATION_CHECKED = {
    LB + 'a fingerprint that does not match',
    UC + 'records how it was confirmed, and refuses a mismatch or a missing method by name',
    UP + 'the confirmation still binds the fingerprint the administrator compared',
}
# D1-d: each guard of the format /2 certificate, red alone in the unit suite.
PEM_FINGERPRINT = {UP + 'refuses a certificate whose sha256 is not the bundle fingerprint by name'}
PEM_EXACTLY_ONE = {UP + 'refuses two certificates by name', UP + 'refuses a certificate with its private key by name'}
PEM_NAMES_ENDPOINT = {UP + 'refuses a certificate that does not name the endpoint host by name'}
PEM_CURRENT = {UP + 'refuses an expired certificate by name'}
TP = '(P) a format /2 registration pins the Service; its search trusts exactly that certificate '
TR = '"Replace endpoint certificate": a session + step-up act on a pinned source '
TC = 'the core function runs in the transaction of its caller, burns no step-up and records the evidence it is given '
PIN_WRITE = {
    TP + 'a /2 registration records the certificate and pins the row in the same act, with one audit row',
    TP + 'the administration read (the Knowledge page) reports the pinned source as pinned, with the pinned fingerprint',
    TP + 'the search reaches the pinned source with no test trust anchor',
    TC + 'refuses a stale expected certificate, applies with the current one, names the evidence, and rolls back with its caller',
}
REPLACE_STEP_UP = {
    TR + '(A) the act re-pins the row in one transaction, keeps the revision, writes ONE audit row, and the next search trusts the new certificate',
    TR + "(S) after the act, the step-up is bound to the action and the NEW fingerprint: none, another action's, another fingerprint's and another Account's are refused",
}
PINNED_FOR_LIFE = {'(M) migration 175 pins its CHECKs by name, and a pinned row stays pinned for life'}
CONFIRMATION_RECORDED = {
    LA + '(A) an administrator session registers the source in one act with one audit row',
}
NO_SECRET = {
    UR + 'carries the audience, the issuer, the public assertion and lifecycle keys, and no secret',
}
REFERENCE_RESOLVES = {
    LK + '(a) a reference that already resolves is refused, then the same step-up registers once the entry is gone',
    LK + '(a) the name derived from the bundle name, with no slug given, is checked the same way',
    LK + '(a) a Service deleted while its bearer stays placed cannot pass that bearer to a new endpoint under its old slug',
}
REFERENCE_ENVIRONMENT_ENTRY = {
    LK + '(b) an entry under the exact name that does not resolve (no bearer yet) is refused as an entry',
    *(LK + f'(b) an entry that is the same name after folding ({label}) is refused as an entry' for label in (
        'upper case', 'other separators', 'surrounding and inner whitespace', 'Unicode compatibility forms',
        'an invisible character')),
}
REFERENCE_SERVICE_ROW = {
    LA + '(D) duplicates are refused by name: the endpoint, the fingerprint and the slug; nothing written, nothing spent',
    *(LK + f'(c) a reference recorded by {label} is refused, whatever its slug' for label in (
        'a published Service', 'a retired Service', 'a draft Service, case and separators folded')),
}

AUDIT_BEFORE_ANSWER = {
    *(LO + f'a refusal from the act ({label}) answers only after its denied row is written' for label in (
        'an invalid bundle', 'a step-up refusal', 'a Service registry refusal', 'a lifecycle policy denial',
        'a taken channel-credential reference')),
    LO + 'the denied row carries the named details of the refusal it answers',
    LO + 'a failed denied-audit write still answers the refusal by name, after the attempt, and is logged as a warning '
         'without the caught text',
}

CF = '(F) filing: anyone the door admits prepares; filing changes nothing and reads no owner-plane value '
CD = '(D) deciding: a root session only, one step-up, applied as filed '
CP = '(P) parity per plane (E537): MCP, REST, the CLI and the session door '
CONFIGURATION_ROOT_ONLY = {
    CD + 'D1: an operator administrator sees the item and is refused, before the step-up is spent; her own filing too',
    CP + 'P2: the preview names the target as requestable on every filing door, decided by a root session only',
}
CONFIGURATION_CEILING = {
    CD + 'D3: the apply refuses DECIDER_CEILING_EXCEEDED to a session without root, and applies for one with it',
}
CONFIGURATION_SECRET_FIELD = {
    CF + 'F2: a secret value is refused SECRET_VALUE_REFUSED wherever it is named, and nothing is written',
    CP + 'P1: the same change files the same stored request on every plane, and each refuses a secret alike',
}
CONFIGURATION_SECRET_URL = {
    CF + 'F2: a secret value is refused SECRET_VALUE_REFUSED wherever it is named, and nothing is written',
}
CONFIGURATION_EVERY_BEFORE = {
    CD + 'D4: a stale before value lapses the item TARGET_CHANGED, committed; every filed field is compared, not only the first',
}
CONFIGURATION_BEFORE_FILED = {
    CF + 'F3: every changed field carries its before value; unknown fields, an unchanged change and a non-knowledge Service are '
         'refused by name',
}
CONFIGURATION_STORED_SESSION = {
    CD + 'D5: a bearer and the break-glass session are refused, the token unspent and the item pending',
}
CONFIGURATION_AS_FILED = {
    CD + 'D6: approved or denied as filed: any edit is EDIT_ONLY_NARROWS and a fingerprint is UNKNOWN_FIELD, the token unspent',
}

# (name, file, anchor, replacement, the exact set of tests that must fail)
CONTROLS = [
    ('the step-up is not burned: the act runs on any token, or none', SERVICE,
     '    const stepUp = await burnStepUp(client, { stepUpToken: input.stepUpToken, principalId: input.principalId, fingerprint: bundle.certificateSha256 });\n',
     "    const stepUp = true ? { tokenId: '00000000-0000-4000-8000-000000000000', method: 'none' }\n"
     '      : await burnStepUp(client, { stepUpToken: input.stepUpToken, principalId: input.principalId, fingerprint: bundle.certificateSha256 });\n',
     STEP_UP),
    ('the session-only gate admits a bearer', ROUTE,
     '  if (!isLoginSessionKind(req.authMethod)) {\n    return {\n',
     '  if (false && !isLoginSessionKind(req.authMethod)) {\n    return {\n',
     SESSION_ONLY),
    ('the confirmed fingerprint is not compared with the bundle', SERVICE,
     '  if (normalizeFingerprint(confirmed) !== bundle.certificateSha256) {\n',
     '  if (false && normalizeFingerprint(confirmed) !== bundle.certificateSha256) {\n',
     CONFIRMATION_CHECKED),
    ('the audit row does not record the confirmed fingerprint', SERVICE,
     '        certificateSha256: bundle.certificateSha256,\n        fingerprintConfirmation: input.confirmation,\n',
     '',
     CONFIRMATION_RECORDED),
    ('the return bundle carries the resolved channel credential', SERVICE,
     '    credentialReference: service.knowledgeCoreCredentialRef,\n    assertionKeys:',
     '    credentialReference: service.knowledgeCoreCredentialRef,\n'
     '    ...({ channelCredential: resolveChannelCredential(service.knowledgeCoreCredentialRef) } as object),\n'
     '    assertionKeys:',
     NO_SECRET),
    ('the free-reference check admits a reference that resolves now', SERVICE,
     "  if (resolveChannelCredential(reference) !== null) {\n    referenceTaken('resolves',",
     "  if (false && resolveChannelCredential(reference) !== null) {\n    referenceTaken('resolves',",
     REFERENCE_RESOLVES),
    ('the free-reference check admits an environment entry of the same folded name', SERVICE,
     '  if (entry !== undefined) {\n',
     '  if (false && entry !== undefined) {\n',
     REFERENCE_ENVIRONMENT_ENTRY),
    ('the free-reference check admits a reference another Service row records', SERVICE,
     '  if (holder) {\n',
     '  if (false && holder) {\n',
     REFERENCE_SERVICE_ROW),
    ('a refusal of the act answers before its denied audit row is written (respond first)', ROUTE,
     '  if (beforeAnswer) await beforeAnswer(code, details);\n  answer();\n',
     '  answer();\n  if (beforeAnswer) await beforeAnswer(code, details);\n',
     AUDIT_BEFORE_ANSWER),
    ('the certificate of a /2 bundle is not compared with its fingerprint', SERVICE,
     '  if (certificate.sha256 !== expectedSha256) {\n',
     '  if (false && certificate.sha256 !== expectedSha256) {\n',
     PEM_FINGERPRINT),
    ('more than one PEM block is read as one certificate', TRUST,
     "  if (blocks.length !== 1 || blocks[0][1] !== 'CERTIFICATE' || outside.length > 0) {\n",
     "  if (false && (blocks.length !== 1 || blocks[0][1] !== 'CERTIFICATE' || outside.length > 0)) {\n",
     PEM_EXACTLY_ONE),
    ('a certificate that does not name the endpoint host is accepted', SERVICE,
     '  if (unnamed !== undefined) {\n',
     '  if (false && unnamed !== undefined) {\n',
     PEM_NAMES_ENDPOINT),
    ('an expired certificate is accepted', SERVICE,
     '  if (!certificateCurrent(certificate)) {\n',
     '  if (false && !certificateCurrent(certificate)) {\n',
     PEM_CURRENT),
    ('a /2 registration does not pin the Service row', SERVICE,
     '    if (bundle.certificate) {\n',
     "    if (bundle.certificate && bundle.bundleSha256 === '') {\n",
     PIN_WRITE),
    ('the replace act burns no step-up', SERVICE,
     "    if (typeof input.stepUpToken !== 'string' || input.stepUpToken.length === 0) {\n"
     "      throw await stepUpRequiredError(input.principalId, KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION, certificate.sha256,\n"
     "        `Replacing an endpoint certificate needs a single-use step-up bound to (${KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION}, the new certificate fingerprint)`,\n"
     "        client);\n"
     "    }\n"
     "    const stepUp = await stepUpService.consume(client, {\n"
     "      token: input.stepUpToken, principalId: input.principalId,\n"
     "      action: KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION, targetId: certificate.sha256,\n"
     "    });\n",
     "    const stepUp = { tokenId: '00000000-0000-4000-8000-000000000000', method: 'none' };\n",
     REPLACE_STEP_UP),
    ('a pinned row may go back to the default trust store', MIGRATION_175,
     "  IF OLD.knowledge_endpoint_trust = 'pinned' AND NEW.knowledge_endpoint_trust IS DISTINCT FROM 'pinned' THEN\n",
     '  IF false THEN\n',
     PINNED_FOR_LIFE),
    # KA-3: the configuration target (owner ruling E612, B1 and K-C6).
    # The root-only list in changeTargets.ts is the fallback for a target the table does not define;
    # this one is defined, so its row's decider tier is the live rule.
    ('a configuration change is decided by an administrator, not by a root session alone', TARGET_TABLE,
     "    type: 'knowledge.source_configuration',\n    family: 'knowledge',\n    actIds: ['R9'],\n    filerTier: 'user',\n    decider: { tier: 'root' },\n",
     "    type: 'knowledge.source_configuration',\n    family: 'knowledge',\n    actIds: ['R9'],\n    filerTier: 'user',\n    decider: { tier: 'administrator' },\n",
     CONFIGURATION_ROOT_ONLY),
    ("the configuration apply runs for a session without root (no DECIDER_CEILING_EXCEEDED)", CONFIGURATION_SERVICE,
     "  if (!input.deciderScopes.includes('root')) {\n",
     "  if (!input.deciderScopes.includes('root') && input.deciderScopes.length < 0) {\n",
     CONFIGURATION_CEILING),
    ('a configuration change may carry a secret field', CONFIGURATION_SERVICE,
     "export const CONFIGURATION_SECRET_FIELDS: readonly string[] = ['deliverySecret'];\n",
     "export const CONFIGURATION_SECRET_FIELDS: readonly string[] = [];\n",
     CONFIGURATION_SECRET_FIELD),
    ('a configuration change may carry an endpoint with URL credentials', CONFIGURATION_SERVICE,
     "    return parsed.username.length > 0 || parsed.password.length > 0;\n",
     "    return (parsed.username.length > 0 || parsed.password.length > 0) && parsed.port === 'never';\n",
     CONFIGURATION_SECRET_URL),
    ('the configuration re-check compares only the first filed before field', CONFIGURATION_SERVICE,
     "  const moved = Object.keys(before).sort()\n",
     "  const moved = Object.keys(before).sort().slice(0, 1)\n",
     CONFIGURATION_EVERY_BEFORE),
    ('a configuration change may name a field without its before value', CONFIGURATION_SERVICE,
     "  if (unpaired.length > 0) {\n",
     "  if (unpaired.length > 0 && unpaired.length < 0) {\n",
     CONFIGURATION_BEFORE_FILED),
    # The decide path reads this list itself (ChangeRequestService, the STORED_SESSION_TARGETS test), whatever
    # the table row says, so the list line is the live rule that the break-glass session meets at decide.
    ('a configuration change is decided on the break-glass session', TARGETS,
     "  'knowledge.source_register', 'knowledge.source_certificate', KNOWLEDGE_CONFIGURATION_TARGET,\n",
     "  'knowledge.source_register', 'knowledge.source_certificate',\n",
     CONFIGURATION_STORED_SESSION),
    ('a configuration change may be edited at decide', CONFIGURATION_SERVICE,
     "  [KNOWLEDGE_CONFIGURATION_TARGET]: [],\n",
     "  [KNOWLEDGE_CONFIGURATION_TARGET]: ['knowledgeSubjectMode'],\n",
     CONFIGURATION_AS_FILED),
]
# The suites a control runs, when not SUITES (see the module docstring).
CONTROL_SUITES = {
    'a refusal of the act answers before its denied audit row is written (respond first)': [ORDER_SUITE],
    'the certificate of a /2 bundle is not compared with its fingerprint': [UNIT_SUITE],
    'more than one PEM block is read as one certificate': [UNIT_SUITE],
    'a certificate that does not name the endpoint host is accepted': [UNIT_SUITE],
    'an expired certificate is accepted': [UNIT_SUITE],
    'a /2 registration does not pin the Service row': [TRUST_SUITE],
    'the replace act burns no step-up': [TRUST_SUITE],
    'a pinned row may go back to the default trust store': [TRUST_SUITE],
    # KA-3: each configuration control runs against its live suite alone.
    'a configuration change is decided by an administrator, not by a root session alone': [CONFIGURATION_SUITE],
    'the configuration apply runs for a session without root (no DECIDER_CEILING_EXCEEDED)': [CONFIGURATION_SUITE],
    'a configuration change may carry a secret field': [CONFIGURATION_SUITE],
    'a configuration change may carry an endpoint with URL credentials': [CONFIGURATION_SUITE],
    'the configuration re-check compares only the first filed before field': [CONFIGURATION_SUITE],
    'a configuration change may name a field without its before value': [CONFIGURATION_SUITE],
    'a configuration change is decided on the break-glass session': [CONFIGURATION_SUITE],
    'a configuration change may be edited at decide': [CONFIGURATION_SUITE],
}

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


def run_suites(copy, out, label, suites):
    report = out / f'{label}.json'
    timed_out = False
    with (out / f'{label}.log').open('w') as log:
        try:
            code = subprocess.run(
                ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
                 '--runTestsByPath', *suites, '--json', f'--outputFile={report}'],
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
    print(f'INCONCLUSIVE {what}: {reason}. The suites never reached their declared assertions, so this run is '
          f'no verdict; re-run the drill.', flush=True)
    raise SystemExit(INCONCLUSIVE_EXIT)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for _, path, anchor, replacement, _ in CONTROLS:
        once((ROOT / path).read_text(encoding='utf-8'), anchor, replacement)
    sets = [frozenset(c[4]) for c in CONTROLS]
    if len(set(sets)) != len(sets):
        raise SystemExit('two controls declare the same set of tests')
    if set(CONTROL_SUITES) - {c[0] for c in CONTROLS}:
        raise SystemExit('a suite override names no control')
    if args.describe:
        print(json.dumps([{'control': c[0], 'file': c[1], 'suites': CONTROL_SUITES.get(c[0], SUITES), 'mustFail': sorted(c[4])}
                          for c in CONTROLS], indent=2))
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
    copy = Path(tempfile.mkdtemp(prefix='knowledge-registration-drill-'))
    receipts = []
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        code, tests, suite_messages, timed_out = run_suites(copy, out, 'baseline', ALL_SUITES)
        state, reason = verdict(code, tests, {t['fullName'] for t in tests}, set(), suite_messages, timed_out)
        if state == 'INCONCLUSIVE':
            inconclusive('baseline', reason)
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        ran = {t['suite'] for t in tests}
        if ran != set(ALL_SUITES):
            raise SystemExit(f'the baseline did not run exactly the suites: {sorted(ran ^ set(ALL_SUITES))}')
        names_of = {}
        for name, _, _, _, must_fail in CONTROLS:
            names_of[name] = {t['fullName'] for t in tests if t['suite'] in CONTROL_SUITES.get(name, SUITES)}
            if not must_fail <= names_of[name]:
                raise SystemExit(f'a declared test is absent from the suites: {sorted(must_fail - names_of[name])}')

        for index, (name, path, anchor, replacement, must_fail) in enumerate(CONTROLS, start=1):
            names = names_of[name]
            target = copy / path
            original = target.read_text(encoding='utf-8')
            target.write_text(once(original, anchor, replacement), encoding='utf-8')
            try:
                code, tests, suite_messages, timed_out = run_suites(copy, out, f'control-{index}', CONTROL_SUITES.get(name, SUITES))
            finally:
                target.write_text(original, encoding='utf-8')
            restored = hashlib.sha256(target.read_bytes()).hexdigest() == hashlib.sha256(original.encode('utf-8')).hexdigest()
            failed = {t['fullName'] for t in tests if t['status'] == 'failed'}
            state, reason = verdict(code, tests, names, must_fail, suite_messages, timed_out)
            receipts.append({'control': name, 'file': path, 'suites': CONTROL_SUITES.get(name, SUITES), 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': state == 'RED', 'verdict': state, 'reason': reason,
                             'restored': restored})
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
        after = fingerprints(ROOT)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == after, 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
