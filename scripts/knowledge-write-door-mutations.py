#!/usr/bin/env python3
"""Mutation drill for the NM D-2 knowledge write door (card 0a42b17d; notes design v1.2 sections 3 and 4).

Each control below edits ONE literal anchor in a disposable copy of the tree and runs the door's two suites, the live
one against a REAL disposable PostgreSQL through the production router, the MCP ingress and a stub source:

  backend/src/__tests__/knowledgeWriteDoor.test.ts       (arms, signer, descriptor, caller-input parser)
  backend/src/__tests__/knowledgeWriteDoorLive.test.ts   (router + MCP + stub source + real database)

The controls cover every guard NM D-2 adds to the core: a Report or Task link read under the caller's authority (the
scope ceiling and the object authority, each alone), the cited revision of each, the same-source note link, the
link lists, the source-minted token and the bare handle, the relay of links / retire / nonce, the 256 KiB body and
1 MiB JSON bounds, the `via` claim (session, CLI session, Agent), and the pre-D-2 door a source gets until its
descriptor declares `write.door_revision: 2` (the gate, its body bound, its request bound, its field refusals, no
`via`, the descriptor value and the one predicate), and the KF-CUT-T named targets ("shared" and {projectId}: relayed
by name, never as another target, never without the caller's task context, and as named beside revisionOf).

Each run gets one of three verdicts:
  RED           every test ran, and exactly the declared tests failed, each at an expect().
  MISS          every test ran to an assertion, and the failed set is not the declared set.
  INCONCLUSIVE  the suites did not reach the declared assertions (a timeout, a compile error, a suite that did not
                load, an unreachable database, a test that failed by a thrown error). No verdict; exit status 3.
The source tree is never edited: its bytes are fingerprinted before and after.

Usage (from the repository root, backend dependencies installed):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/knowledge-write-door-mutations.py --output-dir /tmp/knowledge-write-door-drill [--only N,N]
  python3 scripts/knowledge-write-door-mutations.py --describe   # checks every anchor, no database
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
SUITES = ['src/__tests__/knowledgeWriteDoor.test.ts', 'src/__tests__/knowledgeWriteDoorLive.test.ts']
EXECUTOR = 'backend/src/services/KnowledgeWriteExecutor.ts'
ARMS = 'backend/src/services/KnowledgeArmEvaluator.ts'
SIGNER = 'backend/src/services/KnowledgeAssertionSigner.ts'
POLICY = 'backend/src/services/KnowledgeSourcePolicy.ts'
DESCRIPTOR = 'backend/src/utils/serviceDescriptor.ts'
BODY = 'backend/src/utils/jsonBodyTypes.ts'

# The tests, by full name (describe + title), each written once.
B1 = '(9) NM D-2 — a Report or Task link the caller cannot read is link_not_readable, whatever else is right '
B1_REPORT_OBJECT = B1 + 'a Report link the caller may not read (object authority) is refused link_not_readable; nothing is dialed'
B1_REPORT_SCOPE = B1 + 'a readable Report cited by a caller without reports:read (the scope ceiling) is refused link_not_readable'
B1_TASK_OBJECT = B1 + 'a Task link the caller may not read (object authority) is refused link_not_readable; nothing is dialed'
B1_TASK_SCOPE = B1 + 'a readable Task cited by a caller without tasks:read (the scope ceiling) is refused link_not_readable'
B1_FOREIGN_ENTRY = B1 + "a Task link naming another Task's stream entry is link_revision_invalid"
D8 = '(8) NM D-2 — via claim, governed links, retire and nonce '
D8_VIA = D8 + 'browser login session reaches /knowledge-writes with via: session; Connector sends via: connector'
D8_LINKS = D8 + 'governed note, report, task and attachment links are checked before dialing, and unsealed note links relay to the source'
D8_RETIRE = D8 + 'retire: true with revisionOf relays retire: true to the source and returns retire: true in the preview'
D11 = '(11) NM D-2 — note links are exactly the listed handles, and a D-2 request carries a whole 256 KiB body '
D11_LISTS = D11 + 'every rh-handle link must be listed in links, and every listed handle must appear in content'
D11_WHOLE = D11 + 'a 256 KiB body that escapes to about 460 KB of JSON reaches a D-2 source whole'
B4 = '(10) NM D-2 — a source that does not declare the D-2 door gets the pre-D-2 door: no deploy order gives a 502 '
B4_SIZES = B4 + 'every body size up to 256 KiB answers 200 or a named 400, never a 502; nothing over 64 KiB reaches the gateway; no via'
B4_FIELDS = B4 + 'the D-2 fields are refused by name before anything is dialed'
B4_VERBATIM = B4 + 'a governed link in content is checked, then relayed as the text it is (no links list, no D-2 field)'
B4_CONTROL = B4 + 'control: once the source declares the D-2 door, the same 100 KiB body is relayed with via'
LIVE_BOUND = ('(6) C.16 bounds are the caller input contract, refused by name before any dial the bounds are '
              'inclusive: exactly 262144 bytes of multi-byte content and 200 characters of title reach the source')
LIVE_BOUNDS = ('(6) C.16 bounds are the caller input contract, refused by name before any dial each bound refuses with '
               'content_invalid and its field; the stub is never reached')
U_PARSE = 'C.16 — the caller input contract, parsed before anything else happens propose: defaults, and every bound named by its field'
U_SIGN = 'C.3 — the write assertion: its own typ, its own producer set, op/tsk/prj signs the ratified write header and claims, with the core-attested task context'
U_VIA = ('C.3 — the write assertion: its own typ, its own producer set, op/tsk/prj attests via as session for a browser login '
         'session, connector for a Connector, and agent for an Agent')
U_CLI = ('C.3 — the write assertion: its own typ, its own producer set, op/tsk/prj a CLI login session is a connector, never '
         'session (the CLI writes agent-derived, notes design §4.4)')
# DD-5 (c69cf981): the review-release rel claim is signed only under via = session, so a
# session no longer attested as session also reddens the two DD-5 rel tests.
U_DD5_REL = ('DD-5 — knowledge-documents:write scope, document descriptor block, claims, headers, and MCP tools '
             'evaluates document write arms under knowledge-documents:write and signs knd, dsh, dln, rel claims')
L_DD5_REL = ('DD-5 — core document routes, streaming propose, review-release, status, and search original sealing '
             'enforces §7.5 owner login-session + step-up gate on review-release and signs rel: true; supports document retire over MCP')
U_DOOR = 'D-8/D-9 — the descriptor write block and the write predicate NM D-2: the optional door_revision is exactly 2; the predicate reads only that'

# KF-CUT-T (card 5d7859f8): the named targets "shared" and {projectId}.
U_NAMED = ('C.16 — the caller input contract, parsed before anything else happens KF-CUT-T: the named targets "shared" '
           'and {projectId} parse; their near misses are refused by name')
L12 = '(12) KF-CUT-T — the named targets "shared" and {projectId} are relayed by name, on REST and MCP alike '
L12_SHARED = L12 + '"shared" without a Task goes as {kind: shared} with no task context; the base answer is previewed and committed'
L12_PROJECT = L12 + '{projectId} goes as {kind: project, id: <that project>}, never the task context project'
L12_SHARED_TASK = (L12 + '"shared" with a taskId carries the task context to the source, which refuses it '
                   '(403 audience_exceeds_basis, refusedBy source)')
L12_MCP = L12 + 'MCP relays the same bodies to the same wire as REST'
L12_REV = L12 + 'with revisionOf a named target is relayed as named beside revision_of, for the source to compare after resolution'
L12_NEAR = L12 + 'near misses are content_invalid on field target, before any dial'
L3_AGENT_SHARED = ('(3) E2 — an Agent holds knowledge-contents:write only when its mint names it, inside the parent grants '
                   'KF-CUT-T: an Agent naming "shared" still carries its bound Task context, so the source refuses it '
                   '(an Agent note is never shared)')

VIA = "isSessionAuth ? 'session' : isAgentPrincipal ? 'agent' : 'connector'"
# (name, file, anchor, replacement, the exact set of tests that must fail)
CONTROLS = [
    ('B1: a Report link without the object authority', EXECUTOR,
     "? await authorizationRepository.authorizePoint(actor, 'report', link.reportId, 'read')", '? { allowed: true }',
     {B1_REPORT_OBJECT}),
    ('B1: a Report link without the reports:read ceiling', EXECUTOR,
     "scopesSatisfy(actor.scopes ?? null, 'reports:read')", 'true', {B1_REPORT_SCOPE}),
    ('B1: a Task link without the object authority', EXECUTOR,
     "? await authorizationRepository.authorizePoint(actor, 'task', link.taskId, 'read')", '? { allowed: true }',
     {B1_TASK_OBJECT}),
    ('B1: a Task link without the tasks:read ceiling', EXECUTOR,
     "scopesSatisfy(actor.scopes ?? null, 'tasks:read')", 'true', {B1_TASK_SCOPE}),
    ("a Task link's stream entry of any Task", EXECUTOR,
     "'SELECT id FROM task_stream_entries WHERE id = $1 AND task_id = $2 AND redacted_at IS NULL',\n          [link.streamEntryId, link.taskId],",
     "'SELECT id FROM task_stream_entries WHERE id = $1 AND redacted_at IS NULL',\n          [link.streamEntryId],",
     {B1_FOREIGN_ENTRY}),
    ("a Report link's cited revision not compared", EXECUTOR,
     ' || String(report.content_hash) !== link.contentHash) {', ') {', {D8_LINKS}),
    ('a note link bound to another source', EXECUTOR,
     'if (link.address.sourceId !== row.id) {', 'if (false) {', {D8_LINKS}),
    ('the links list not relayed', EXECUTOR,
     'if (wireLinks.length > 0) payload.links = wireLinks;', '', {D8_LINKS}),
    ('the nonce not relayed', EXECUTOR,
     'if (request.nonce !== null) payload.nonce = request.nonce;\n    if (wireLinks.length > 0) payload.links = wireLinks;',
     'if (wireLinks.length > 0) payload.links = wireLinks;', {D8_LINKS}),
    ('retire not relayed', EXECUTOR, 'if (request.retire) payload.retire = true;', '', {D8_RETIRE}),
    ('a source-minted rb:link token accepted in content', EXECUTOR,
     "if (contentText.includes('rb:link/')) {", 'if (false) {', {U_PARSE}),
    ('a bare rh-handle accepted outside a link', EXECUTOR,
     "if (stripped.includes('rh-handle:')) {", "if (stripped.includes('rh-handle:') && false) {", {U_PARSE}),
    ('retire without revisionOf', EXECUTOR, 'if (retire && revisionOf === null) {', 'if (false) {', {U_PARSE}),
    ('an unlisted rh-handle link', EXECUTOR,
     'if (declaredByHandle !== null && !declaredByHandle.has(handle)) {', 'if (false) {', {D11_LISTS}),
    ('a listed handle absent from content', EXECUTOR,
     '[...declaredByHandle.keys()].some((h) => !seenHandles.has(h))', '[...declaredByHandle.keys()].some(() => false)',
     {D11_LISTS}),
    ('the 256 KiB body bound lowered', EXECUTOR,
     'export const KNOWLEDGE_NOTE_MAX_CONTENT_BYTES = 256 * 1024;', 'export const KNOWLEDGE_NOTE_MAX_CONTENT_BYTES = 128 * 1024;',
     {U_PARSE, LIVE_BOUND, D11_WHOLE}),
    ('the D-2 request bound lowered', EXECUTOR,
     'export const KNOWLEDGE_WRITE_MAX_REQUEST_BYTES = 512 * 1024;', 'export const KNOWLEDGE_WRITE_MAX_REQUEST_BYTES = 300 * 1024;',
     {D11_WHOLE}),
    # A lowered Express limit answers its own 413 to the (6) 512 KiB-of-JSON case too, before the door's named refusal.
    ('the JSON body limit lowered', BODY, 'limit: 1048576 };', 'limit: 409600 };', {D11_WHOLE, LIVE_BOUNDS}),
    ('B4: every source spoken to as a D-2 door', EXECUTOR,
     'const d2Door = evaluation.d2Door;', 'const d2Door = true;', {B4_SIZES, B4_FIELDS}),
    ('B4: the pre-D-2 body bound dropped', EXECUTOR,
     "if (Buffer.byteLength(request.content, 'utf8') > KNOWLEDGE_NOTE_MAX_CONTENT_BYTES_PRE_D2) {", 'if (false) {', {B4_SIZES}),
    ('B4: the pre-D-2 request bound dropped', EXECUTOR,
     'const maxRequestBytes = d2Door ? KNOWLEDGE_WRITE_MAX_REQUEST_BYTES : KNOWLEDGE_WRITE_MAX_REQUEST_BYTES_PRE_D2;',
     'const maxRequestBytes = KNOWLEDGE_WRITE_MAX_REQUEST_BYTES;', {B4_SIZES}),
    ('B4: the D-2 fields sent to a pre-D-2 source', EXECUTOR, 'if (d2Field !== null) {', 'if (d2Field !== null && request.title.length > 1000) {', {B4_FIELDS}),
    ('B4: via signed towards a pre-D-2 source', SIGNER,
     "...(arms.d2Door || effectiveKind === 'document' ? { via: arms.via } : {}),", 'via: arms.via,', {U_SIGN, U_VIA, B4_SIZES}),
    ('B4: any door_revision accepted', DESCRIPTOR,
     'if (write.door_revision !== undefined && write.door_revision !== 2) {', 'if (false) {', {U_DOOR}),
    ('B4: every write block read as the D-2 door', POLICY,
     'return descriptorBlock?.write?.door_revision === 2;', 'return descriptorBlock?.write !== undefined;',
     {U_DOOR, U_SIGN, U_VIA, B4_SIZES, B4_FIELDS}),
    # The replacements keep every local read, so the mutant compiles under noUnusedLocals.
    ('via: a login session not attested', ARMS, VIA, "(isSessionAuth && false) ? 'session' : isAgentPrincipal ? 'agent' : 'connector'",
     {U_VIA, D8_VIA, U_DD5_REL, L_DD5_REL}),
    ('via: an Agent not attested', ARMS, VIA, "isSessionAuth ? 'session' : (isAgentPrincipal && false) ? 'agent' : 'connector'", {U_VIA}),
    ('via: a CLI login session attested as session', ARMS,
     "isLoginSessionKind(req.authMethod) && req.authMethod !== 'cli_session'", 'isLoginSessionKind(req.authMethod)', {U_CLI}),
    # KF-CUT-T: a named target never widens or moves a write.
    ('KF-CUT-T: "shared" relayed as the personal target', EXECUTOR,
     '      target = { kind: body.target };', "      target = { kind: body.target === 'shared' ? 'personal' : body.target };",
     {U_NAMED, L12_SHARED, L12_SHARED_TASK, L12_MCP, L12_REV, L3_AGENT_SHARED}),
    ('KF-CUT-T: a named project relayed as the default (the task context project, the wrong project)', EXECUTOR,
     "target = { kind: 'project', id: targetObject.projectId };", "target = { kind: 'default' };",
     {U_NAMED, L12_PROJECT, L12_MCP, L12_REV}),
    # The note door's task-context line, named by the comment that follows it: DD-5 (0ed086db) gave the document door
    # the same line, so the bare line matched twice and the drill stopped before any control ran.
    # DD-5 also made a propose request a note or a document; only a note names a target, so the mutant narrows to a
    # note to compile.
    ('KF-CUT-T: "shared" accepted with a taskId (the task context dropped for a shared target)', EXECUTOR,
     '  act.context = task.context;\n  // A preview or commit re-attests the PROPOSING context',
     "  act.context = request.op === 'propose' && request.kind !== 'document' && request.target !== null"
     " && request.target.kind === 'shared' ? null : task.context;"
     '\n  // A preview or commit re-attests the PROPOSING context',
     {L12_SHARED_TASK, L3_AGENT_SHARED}),
    ('KF-CUT-T: with revisionOf a named target replaced by the revision compartment', EXECUTOR,
     "const namedTarget = request.target !== null\n"
     "      && (request.target.kind === 'shared'\n"
     "        || request.target.kind === 'public'\n"
     "        || request.target.kind === 'project'\n"
     "        || request.target.kind === 'group');",
     'const namedTarget = request.target !== null && false;', {L12_REV}),
    ('KF-CUT-T: a project id that is not a lowercase canonical UUID accepted', EXECUTOR,
     '&& OPAQUE_COMPARTMENT_PATTERN.test(targetObject.projectId)) {', '&& /^[0-9a-fA-F-]{36}$/.test(targetObject.projectId)) {',
     {U_NAMED, L12_NEAR}),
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
    tests = [dict(a, fullName=a['fullName'].strip()) for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = re.sub(r'\x1b\[[0-9;]*m', '', ' '.join(str(f.get('message', '')) for f in result.get('testResults', [])))
    return code, tests, suite_messages, timed_out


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
    thrown = [t for t in failing if 'expect(' not in '\n'.join(t.get('failureMessages', []))]
    if thrown:
        return 'INCONCLUSIVE', f'{len(thrown)} test(s) failed by a thrown error, not an assertion'
    failed = {t['fullName'] for t in failing}
    if code != 0 and failed == must_fail:
        return 'RED', 'exactly the declared tests failed, each at an assertion'
    if not failed:
        return 'MISS', 'no test failed'
    return 'MISS', f'{len(failed & must_fail)} of {len(must_fail)} declared and {len(failed - must_fail)} undeclared tests failed'


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--only', help='comma-separated 1-based control numbers (a partial run never passes the drill)')
    args = parser.parse_args()

    for _, path, anchor, replacement, _ in CONTROLS:
        once((ROOT / path).read_text(encoding='utf-8'), anchor, replacement)
    if args.describe:
        print(json.dumps([{'control': c[0], 'file': c[1], 'mustFail': sorted(c[4])} for c in CONTROLS], indent=2))
        return
    chosen = set(int(n) for n in args.only.split(',')) if args.only else None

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
    copy = Path(tempfile.mkdtemp(prefix='knowledge-write-door-drill-'))
    receipts = []
    failures = 0
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        code, tests, suite_messages, timed_out = run_suites(copy, out, 'baseline')
        names = {t['fullName'] for t in tests}
        state, reason = verdict(code, tests, names, set(), suite_messages, timed_out)
        if state == 'INCONCLUSIVE':
            print(f'INCONCLUSIVE baseline: {reason}', flush=True)
            raise SystemExit(INCONCLUSIVE_EXIT)
        if code != 0 or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        for _, _, _, _, must_fail in CONTROLS:
            if not must_fail <= names:
                raise SystemExit(f'a declared test is absent from the suites: {sorted(must_fail - names)}')
        print(f'baseline: {len(tests)} tests green', flush=True)

        for index, (name, path, anchor, replacement, must_fail) in enumerate(CONTROLS, start=1):
            if chosen is not None and index not in chosen:
                continue
            target = copy / path
            original = target.read_text(encoding='utf-8')
            target.write_text(once(original, anchor, replacement), encoding='utf-8')
            try:
                code, tests, suite_messages, timed_out = run_suites(copy, out, f'control-{index}')
            finally:
                target.write_text(original, encoding='utf-8')
            failed = {t['fullName'] for t in tests if t['status'] == 'failed'}
            state, reason = verdict(code, tests, names, must_fail, suite_messages, timed_out)
            receipts.append({'control': name, 'file': path, 'mustFail': sorted(must_fail), 'failed': sorted(failed),
                             'red': state == 'RED', 'verdict': state, 'reason': reason})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{index:2d} {'RED ' if state == 'RED' else state} {name} -> {len(failed)} failed ({reason})", flush=True)
            if state == 'INCONCLUSIVE':
                raise SystemExit(INCONCLUSIVE_EXIT)
            if state != 'RED':
                failures += 1
                for title in sorted(failed ^ must_fail):
                    print(f"   {'undeclared' if title in failed else 'missing'}: {title}", flush=True)
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == fingerprints(ROOT), 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    if failures:
        raise SystemExit(f'{failures} control(s) did not fail at exactly their declared assertions')
    if chosen is not None:
        raise SystemExit(f'partial run of {len(receipts)} control(s): all red, but a partial run never passes the drill')
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
