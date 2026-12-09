#!/usr/bin/env python3
"""Mutation drill for the step-up grace window and batch approval (card
0ea090b2; design W95 v1.4 section 6 "Mutants, each red on its own"; owner
ruling E988).

Each control edits literal anchors in a disposable copy of the tree, runs
`backend/src/__tests__/stepUpGraceLive.test.ts` against a REAL disposable
PostgreSQL through the production /auth router and approval routes, together
with the route doubles (`stepUpGraceRoutes.test.ts`) and the class census
(`stepUpGraceClassCensus.test.ts`), and requires the run to go red at EXACTLY
the predeclared set of tests, for an assertion (not a compile error, a
timeout or a crashed fixture). No two controls share a must-fail set.

The controls withdraw, one at a time, what the design binds: the window
counted from the sign-in and computed in SQL, the device tripwire, the class,
age, switch and digest checks at the spend, the batch cap and manifest binding,
the no-chaining predicates, the CLI hand-off predicate, the 120 s bound, the
frozen map and the destructive attribute. The source tree is never edited: its
bytes are fingerprinted before and after.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/step-up-grace-mutations.py --output-dir /tmp/step-up-grace-drill
  python3 scripts/step-up-grace-mutations.py --describe   # checks every anchor, no database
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
    'src/__tests__/stepUpGraceLive.test.ts',
    'src/__tests__/stepUpGraceRoutes.test.ts',
    'src/__tests__/stepUpGraceClassCensus.test.ts',
]
STEP_UP = 'backend/src/services/StepUpService.ts'
AUTH = 'backend/src/routes/auth.ts'
APPROVALS = 'backend/src/services/ApprovalService.ts'
GRACE = 'backend/src/services/StepUpGraceService.ts'
MAP = 'backend/src/utils/stepUpGrace.ts'
HANDOFF = 'backend/src/services/CliHandoffService.ts'
TABLE = 'backend/src/utils/changeTargetTable.ts'
BLUEPRINT = 'backend/src/services/ServiceAndBlueprintChangeTargets.ts'
TASKS = 'backend/src/services/TaskChangeTargets.ts'
HOLDS = 'backend/src/services/IdentityAndConnectorChangeTargets.ts'

# The tests, by title (assertionResults[].title), as the suites declare them.
G_APPROVE = 'G grace approves a phase.goal filed before the sign-in, records provenance, and ends 120 s after the sign-in'
G_LAG_121 = 'G an anchor whose sign-in is 121 s back is refused window_passed although it was minted a second ago'
G_LAG_119 = 'G an anchor whose sign-in is 119 s back mints, and the token expires at authenticated_at + 120 s'
G_DEVICE = 'G another device key is refused device_changed and the ordinary sign-in still works'
G_NOT_LISTED = 'G task.roles, both default Verifiers, a grant and every H target are refused grace'
G_ARCHIVE_REVIEW = 'G task.archive is offered grace off Review and Lease, and refused in Review or under a live Lease'
G_CLASS_AT_CONSUME = 'G a grace token for a task.archive is refused at the spend once the Task went to Review'
G_FILED_AFTER = 'G a request filed after the sign-in is refused filed_after_sign_in'
G_DIGEST = 'G a request changed after it was shown is refused 409 APPROVAL_CHANGED_SINCE_SHOWN, token unspent, request pending'
G_NO_CHAIN_GRACE = 'G a grace row never anchors, so grace never chains'
G_NO_CHAIN_BATCH = 'G a batch row never anchors'
G_NO_CHAIN_HANDOFF = 'G an interactive row bound to a CLI hand-off never anchors'
G_HANDOFF = 'G the CLI hand-off spends an interactive oidc token but refuses a grace or batch token'
B_TEN = 'B ten requests are approved with one sign-in, each spending its own batch token'
B_REFUSED_BEFORE = 'B eleven items, a duplicate, a hash mismatch, a missing manifest and an H item are refused before any sign-in'
B_CHANGED = 'B one item changed after the sign-in is refused 409 and stays pending; the others are approved'
P_SESSION = 'P a grace token minted in one session is refused when spent from another session of the same Account'
P_DEVICE = 'P a grace token is refused when spent from another device key in its own session'
P_BATCH_CLASS = 'P a batch token row for a class H request is refused at the spend, token unspent'
P_GRACE_AGE = 'P a grace token row whose sign-in precedes the request is refused at the spend, token unspent'
S_OFF = 'S switching grace off refuses the mint and the spend of a token minted while it was on; batch likewise'
R_COLLECT_MISMATCH = 'with a manifest that is not the binding is refused and mints nothing'
C_EVERY_TARGET = 'every registered change target is classified, and the map names no target the table lacks'
C_COUNT = 'the classes count L 2 + B 25 + H 62 = 89 after E1425, and the raw L 2 + B 24 + H 63 = 89 with its one named move undone'
C_KINDS = 'every kind other than change, grant and credential (E1425) is H; grant and credential are B'
C_Q1 = 'E1425 leaves credential.issue and warrant.resume H pending Q1, and identity.role, credential.scopes, warrant.edit and warrant.revoke H'
C_GATES = '(a) every target with an operation field names its one exported constant, and its module gates through it'
C_LITERALS = '(a) no validator compares an operation against a literal its module constants lack'
C_DESTRUCTIVE_NAMED = '(a) a destructive operation value is named by the declaration'
C_DELETE_ROW = '(b) a target with a DELETE catalogue row never declares never'
C_LB_DESTRUCTIVE = 'no L or B target is destructive'
C_L_SHAPE = 'no L target is decided by root or one Account, governs principals:*, asks a fingerprint or carries a Verifier field'
C_B_ROOT = 'no B target is decided by root, by tier, by a root-session rule or for some rows'
C_FROZEN = 'the map cannot be edited at runtime'

# (name, [(file, anchor, replacement), ...], the exact set of tests that must fail)
CONTROLS = [
    ('G4: the window is counted from the token row created_at, not the sign-in itself', [
        (STEP_UP, '              now() < authenticated_at + make_interval(secs => $3) AS live,',
         '              now() < created_at + make_interval(secs => $3) AS live,'),
        (STEP_UP, '          AND now() < a.authenticated_at + make_interval(secs => $8)',
         '          AND now() < a.created_at + make_interval(secs => $8)'),
    ], {G_LAG_121}),
    ('G4 / N5: expires_at is computed in JS', [
        (STEP_UP, "              least(now() + interval '5 minutes', a.authenticated_at + make_interval(secs => $8)),",
         "              ($9::timestamptz),"),
        (STEP_UP, "        input.shownDigest, GRACE_WINDOW_SECONDS],",
         "        input.shownDigest, GRACE_WINDOW_SECONDS, new Date(Date.now() + 300_000).toISOString()],"),
    ], {G_APPROVE, G_LAG_119}),
    ('G3: the device key is not compared', [
        (AUTH, "  if (anchor.deviceKey !== deviceKeyOf(loginClientKey(req), req.headers['user-agent'])) {",
         "  if (anchor.id === 'never' && anchor.deviceKey !== deviceKeyOf(loginClientKey(req), req.headers['user-agent'])) {"),
    ], {G_DEVICE}),
    ('G5: the class is not judged again at the spend', [
        (APPROVALS, '  if (!admitted) await refuseStepUp(',
         '  if (!admitted && approvalId === \'never\') await refuseStepUp('),
    ], {G_CLASS_AT_CONSUME, P_BATCH_CLASS}),
    ('G6: a request filed after the sign-in is not refused at mint', [
        (GRACE, "  if (predates.rows[0]?.predates !== true) return { ok: false, reason: 'filed_after_sign_in' };",
         "  if (predates.rows[0]?.predates !== true && row.id === 'never') return { ok: false, reason: 'filed_after_sign_in' };"),
    ], {G_FILED_AFTER}),
    ('G7: the digest is not recomputed at the spend', [
        (APPROVALS, '  if (decisionDigestOfRow(row) !== binding.shownDigest) {',
         "  if (decisionDigestOfRow(row) !== binding.shownDigest && approvalId === 'never') {"),
    ], {G_DIGEST, B_CHANGED}),
    ('G9: the switch is not read at the spend', [
        (APPROVALS, '  if (!switchOn) await refuseStepUp(',
         "  if (!switchOn && approvalId === 'never') await refuseStepUp("),
    ], {S_OFF}),
    ('section 4.1: the server batch cap is dropped', [
        (MAP, "  if (value.length > APPROVAL_BATCH_MAX) return { refusal: 'APPROVAL_BATCH_TOO_LARGE' };",
         "  if (value.length > APPROVAL_BATCH_MAX * 100) return { refusal: 'APPROVAL_BATCH_TOO_LARGE' };"),
    ], {B_REFUSED_BEFORE}),
    ('section 4.4: the manifest hash is not checked against the binding', [
        (AUTH, '  if (manifestHash !== targetId.toLowerCase()) {',
         "  if (manifestHash !== targetId.toLowerCase() && targetId === 'never') {"),
    ], {B_REFUSED_BEFORE, R_COLLECT_MISMATCH}),
    ('G2: a batch token can anchor', [
        (STEP_UP, "          AND provenance = 'interactive' AND handoff_id IS NULL\n",
         "          AND provenance IN ('interactive', 'batch') AND handoff_id IS NULL\n"),
        (STEP_UP, "          AND a.provenance = 'interactive' AND a.handoff_id IS NULL\n",
         "          AND a.provenance IN ('interactive', 'batch') AND a.handoff_id IS NULL\n"),
    ], {G_NO_CHAIN_BATCH}),
    ("SG-2: the anchor drops provenance = 'interactive' (grace chains)", [
        (STEP_UP, "          AND provenance = 'interactive' AND handoff_id IS NULL\n",
         "          AND handoff_id IS NULL\n"),
        (STEP_UP, "          AND a.provenance = 'interactive' AND a.handoff_id IS NULL\n",
         "          AND a.handoff_id IS NULL\n"),
    ], {G_NO_CHAIN_GRACE, G_NO_CHAIN_BATCH}),
    ('G2 / N4: the anchor drops handoff_id IS NULL', [
        (STEP_UP, "          AND provenance = 'interactive' AND handoff_id IS NULL\n",
         "          AND provenance = 'interactive'\n"),
        (STEP_UP, "          AND a.provenance = 'interactive' AND a.handoff_id IS NULL\n",
         "          AND a.provenance = 'interactive'\n"),
    ], {G_NO_CHAIN_HANDOFF}),
    ('G10: the CLI hand-off spends a derived token', [
        (HANDOFF, "                AND provenance = 'interactive'\n              RETURNING id, method`,",
         "              RETURNING id, method`,"),
    ], {G_HANDOFF}),
    ('G4: 120 s is raised to 300 s', [
        (MAP, 'export const STEP_UP_GRACE_SECONDS = 120;', 'export const STEP_UP_GRACE_SECONDS = 300;'),
    ], {G_APPROVE, G_LAG_121, G_LAG_119}),
    ('B2: task.roles is put in L', [
        (MAP, "const L_TARGETS = ['phase.goal', 'task.archive'] as const;",
         "const L_TARGETS = ['phase.goal', 'task.archive', 'task.roles'] as const;"),
        (MAP, "  'task.roles', 'project.default_verifier', 'phase.default_verifier',",
         "  'project.default_verifier', 'phase.default_verifier',"),
    ], {C_COUNT, C_L_SHAPE, G_NOT_LISTED, B_TEN}),
    ("B4: service.lifecycle is put in B with destructive 'never'", [
        (MAP, "  'warrant.create',\n] as const;",
         "  'warrant.create', 'service.lifecycle',\n] as const;"),
        (MAP, "  'task.delete', 'phase.delete', 'report.delete', 'knowledge.repository_erase', 'service.lifecycle',",
         "  'task.delete', 'phase.delete', 'report.delete', 'knowledge.repository_erase',"),
        (TABLE, "  'service.lifecycle': ['delete'],", "  'service.lifecycle': 'never',"),
    ], {C_COUNT, C_DESTRUCTIVE_NAMED, C_DELETE_ROW}),
    ('N12: the task.archive predicate is dropped', [
        (MAP, "  if (!found || String(found.status) === 'review' || found.has_lease === true) return 'B';",
         "  if (!found) return 'B';"),
    ], {G_ARCHIVE_REVIEW, G_CLASS_AT_CONSUME}),
    # ── round-1 review: the spend re-checks the token row (N1, N2: R5, R6) ──
    ('N1: a derived token is spent from another session', [
        (APPROVALS, '  if (!binding.sessionId || binding.sessionId !== (input.deciderSession?.sessionId ?? null)) {',
         "  if (approvalId === 'never' && (!binding.sessionId || binding.sessionId !== (input.deciderSession?.sessionId ?? null))) {"),
    ], {P_SESSION}),
    ('N1: a derived token is spent from another device key', [
        (APPROVALS, '  if (!binding.deviceKey || binding.deviceKey !== (input.deciderSession?.deviceKey ?? null)) {',
         "  if (approvalId === 'never' && (!binding.deviceKey || binding.deviceKey !== (input.deciderSession?.deviceKey ?? null))) {"),
    ], {P_DEVICE}),
    ('R5: the batch spend admits any class', [
        (APPROVALS, "  const admitted = binding.provenance === 'grace' ? cls === 'L' : (cls === 'L' || cls === 'B');",
         "  const admitted = binding.provenance === 'grace' ? cls === 'L' : true;"),
    ], {P_BATCH_CLASS}),
    ('R6: G6 is not judged again at the spend', [
        (APPROVALS, "    if (predates.rows[0]?.predates !== true) await refuseStepUp(",
         "    if (predates.rows[0]?.predates !== true && approvalId === 'never') await refuseStepUp("),
    ], {P_GRACE_AGE}),
    # ── census item 4: each red of the census has its own mutant ──
    ('census 1: a target loses its class', [
        (MAP, "  'report.visibility', 'plugin.capability',", "  'report.visibility',"),
    ], {C_EVERY_TARGET, C_COUNT}),
    ('census 2 (b): a DELETE-row target declares never', [
        (TABLE, "  'task.delete': 'always',", "  'task.delete': 'never',"),
    ], {C_DELETE_ROW}),
    ('census 2 (a): a validator accepts a literal its constant lacks', [
        (BLUEPRINT, '  if (!isAcceptedOperation(BLUEPRINT_LIFECYCLE_OPERATIONS, op)) {',
         "  if (!isAcceptedOperation(BLUEPRINT_LIFECYCLE_OPERATIONS, op) && op !== 'purge') {"),
    ], {C_LITERALS}),
    ('census 2 (a): a validator gates through a list of its own', [
        (HOLDS, '  if (!isAcceptedOperation(CONNECTOR_HOLD_OPERATIONS, op)) {',
         "  if (!['set', 'clear', 'release'].includes(op as string)) {"),
    ], {C_GATES}),
    ('census 2 (a): a destructive operation is left out of the declaration', [
        (TABLE, "  'litellm.change': ['model.delete', 'key.delete'],", "  'litellm.change': ['model.delete'],"),
    ], {C_DESTRUCTIVE_NAMED}),
    ('census 3: an L target declares itself destructive', [
        (TABLE, "  'phase.goal': 'never',", "  'phase.goal': 'always',"),
    ], {C_LB_DESTRUCTIVE}),
    ('census 3: a root-tier target is put in B', [
        (MAP, "  'warrant.create',\n] as const;", "  'warrant.create', 'grant.edit',\n] as const;"),
        (MAP, "  'grant.edit', 'grant.revoke', 'identity.create',", "  'grant.revoke', 'identity.create',"),
    ], {C_COUNT, C_B_ROOT}),
    ('census 3: an authority-edit request is classed B', [
        (MAP, "  'authority-edit': 'H',", "  'authority-edit': 'B',"),
    ], {C_KINDS}),
    # E1425 (design v0.2 C1): credential.issue joins a batch before the owner answers Q1.
    # Its H example in the grace suite is credential.issue, so the two refusal tests fail too.
    ('Q1: credential.issue is put in B', [
        (MAP, "  'credential.scopes', 'credential.issue',", "  'credential.scopes',"),
        (MAP, "  'warrant.create',\n] as const;", "  'warrant.create', 'credential.issue',\n] as const;"),
    ], {C_Q1, C_COUNT, B_REFUSED_BEFORE, P_BATCH_CLASS}),
    ('census 3: the map is editable at runtime', [
        (MAP, 'export const CHANGE_TARGET_CLASS: Readonly<Record<string, ApprovalClass>> = Object.freeze(Object.fromEntries([',
         'export const CHANGE_TARGET_CLASS: Readonly<Record<string, ApprovalClass>> = (Object.fromEntries(['),
    ], {C_FROZEN}),
]

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')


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


def run_suite(copy, out, label):
    report = out / f'{label}.json'
    command = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
               '--runTestsByPath', *SUITES, '--json', f'--outputFile={report}']
    with (out / f'{label}.log').open('w') as log:
        code = subprocess.run(command, cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=1200).returncode
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [a for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = ' '.join(str(f.get('message', '')) for f in result.get('testResults', []))
    return code, tests, re.sub(r'\x1b\[[0-9;]*m', '', suite_messages)


def apply(copy, edits):
    """Apply every edit of one control; return the originals to restore."""
    originals = {}
    for path, anchor, replacement in edits:
        target = copy / path
        text = target.read_text()
        originals.setdefault(path, text)
        target.write_text(once(text, anchor, replacement))
    return originals


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--only', type=int, action='append', help='run only the control with this 1-based index')
    parser.add_argument('--observe', action='store_true', help='record every control and continue past a miss (never a gate)')
    args = parser.parse_args()

    for _, edits, _ in CONTROLS:
        texts = {}
        for path, anchor, replacement in edits:
            texts[path] = once(texts.get(path, (ROOT / path).read_text()), anchor, replacement)
    sets = [frozenset(c[2]) for c in CONTROLS]
    if len(set(sets)) != len(sets) or any(not s for s in sets):
        raise SystemExit('every control must declare a non-empty must-fail set that no other control shares')
    if args.describe:
        print(json.dumps([{'control': c[0], 'files': sorted({e[0] for e in c[1]}), 'mustFail': sorted(c[2])}
                          for c in CONTROLS], indent=2))
        return

    require_disposable_database()
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='step-up-grace-drill-'))
    receipts = []
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        code, tests, _ = run_suite(copy, out, 'baseline')
        titles = [t['title'] for t in tests]
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        if len(set(titles)) != len(titles):
            raise SystemExit('two tests share a title, so a declared title would not name one test')
        for _, _, must_fail in CONTROLS:
            if not set(must_fail) <= set(titles):
                raise SystemExit(f'a declared test is absent from the suites: {sorted(set(must_fail) - set(titles))}')

        for index, (name, edits, must_fail) in enumerate(CONTROLS, start=1):
            if args.only and index not in args.only:
                continue
            originals = apply(copy, edits)
            try:
                code, tests, suite_messages = run_suite(copy, out, f'control-{index}')
            finally:
                for path, text in originals.items():
                    (copy / path).write_text(text)
            failed = {t['title'] for t in tests if t['status'] == 'failed'}
            messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(
                m for t in tests if t['status'] == 'failed' for m in t.get('failureMessages', [])))
            semantic = code != 0 and sorted(t['title'] for t in tests) == sorted(titles) and failed == set(must_fail) \
                and all('expect(' in '\n'.join(t.get('failureMessages', [])) for t in tests if t['status'] == 'failed') \
                and not re.search(r'TS\d{4}|SyntaxError|Test suite failed to run|Exceeded timeout|ECONNREFUSED',
                                  messages + suite_messages)
            receipts.append({'control': name, 'files': sorted({e[0] for e in edits}), 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': semantic})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if semantic else 'MISS'} {name} -> {sorted(failed)}", flush=True)
            if not semantic and not args.observe:
                raise SystemExit(f'control did not fail at its declared assertions: {name}')
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        after = fingerprints(ROOT)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == after, 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    reds = sum(1 for r in receipts if r['red'])
    if args.observe:
        print(f'observe: {reds} of {len(receipts)} controls red at their declared assertions; source unchanged')
        return
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
