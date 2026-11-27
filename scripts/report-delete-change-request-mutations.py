#!/usr/bin/env python3
"""Mutation drill for E767 amendment A1 (card 5752ccb0): approving a
`report.delete` change request runs the direct delete's evidence check, and
the Task terminal writers take their related approval rows before the feed lock.

Each control below edits literal anchors in a disposable copy of the tree,
type-checks the copy (a control that does not compile is refused: it proves
nothing), runs its section's suite and requires that suite to go red at EXACTLY
the predeclared set of tests, for an assertion (not a compile error, a timeout
or a crashed fixture). Every control reddens a different set, so no two
controls can be satisfied by one assertion.

Section 1 runs the A1 tests of `backend/src/__tests__/taskReportLinkLive.test.ts`
(every test whose name or block starts `E767 A1`, selected with `-t`) against a
REAL disposable PostgreSQL through the production router. Its controls withdraw,
one at a time:
  m1. the whole apply check (the requester rule and the decider's standing);
  m2. NOWAIT on the approval path (the direct delete's waiting locks instead);
  m3. the lock order: the Report locked before the linked Tasks;
  m4. rule (ii), a requester that implements a linked Task;
  m5. rule (i) with the decider: the filer's standing is checked instead;
  m6. the filing's readable-Task filter (a seat on an unreadable Task refuses);
  m7. fail closed: a decide without the session's facts gets a stand-in actor;
  c1-c5. feed lock last: the related-approvals lock removed from (moved after
     the first feed emit of) each Task terminal writer: delete, verdict, the
     PATCH into completed or archived, finish of a verification-none Task, and
     the owner completion;
  o3. NOWAIT on the Report row alone (the Tasks stay NOWAIT);
  o5. rule (ii) reads only the first linked Task.
Section 2 runs `backend/src/__tests__/accessRequestTerminalLockOrder.test.ts`
(the reaper's statement order, mocked pool):
  r. the reaper's until-task reverts run before its related-approvals lock.
The source tree is never edited: its bytes are fingerprinted before and after.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/report-delete-change-request-mutations.py --output-dir /tmp/report-delete-drill
  python3 scripts/report-delete-change-request-mutations.py --describe   # checks every anchor, no database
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
LIVE_SUITE = 'src/__tests__/taskReportLinkLive.test.ts'
UNIT_SUITE = 'src/__tests__/accessRequestTerminalLockOrder.test.ts'
SELECT = 'E767 A1'

TARGETS = 'backend/src/services/TaskChangeTargets.ts'
LINKS = 'backend/src/services/TaskReportLinkService.ts'
TASKS = 'backend/src/services/TaskManagerDB.ts'
ATTEMPTS = 'backend/src/services/TaskReviewAttemptService.ts'
ELEMENTS = 'backend/src/services/TaskElementService.ts'
REAPER = 'backend/src/utils/accessRequestTerminal.ts'


# The tests each control must turn red, by title (assertionResults[].title).
def parity(cell):
    return f'E767 A1 parity soft: the approval answers exactly what a direct DELETE by the decider answers ({cell})'


def feed_last(writer, linked):
    return (f'E767 A1 5d report.delete decide vs {writer} (Report linked to the related Task: {str(linked).lower()}):'
            ' no 40P01, both finish, deterministic')


def hard(cell):
    return f"E767 A1 hard: a root decider's hard delete through approval follows the same check ({cell})"


RACE_A = ('E767 A1 race a: a review move holds the Task row: the decide answers busy at once, pending; after the move commits a retry'
          ' refuses')
RACE_B = 'E767 A1 race b: a review attempt being inserted (KEY SHARE on the Task row): busy, then refused'
RULE_II = ("E767 A1 rule (ii): a request filed by an implementer Agent, its Connector or a human claimant is refused whoever approves;"
           " a non-implementer Agent's is applied")
RULE_II_HIGH = ('E767 A1 rule (ii) on two linked Tasks: a human claimant of only the higher-id Task is refused at apply; with the seat'
                ' cleared the same request applies')
RULE_II_LOW = RULE_II_HIGH.replace('higher-id', 'lower-id')
E762 = ('E767 A1 E762: an implementer files a delete of its own live-linked Report: refused at filing (REST, preview, MCP); unreadable:'
        ' filed, refused at apply, approved after an unlink')
FAIL_CLOSED = ("E767 A1 fail closed: a decide without the deciding session's facts, or with a null principal, is refused, never decided"
               " by a made-up actor")
CONCEALMENT = ('E767 A1 concealment: the filing answers a seat on an unreadable Task exactly as an unlinked Report; refusals are'
               ' identical for a readable and an unreadable linked Task')
RACE_C = ('E767 A1 race c: a link to a second Task commits between the read and the Report lock: the re-read sees it and the apply'
          ' refuses on that Task')
RACE_G = ('E767 A1 race g: another session holds the Report row: the decide answers busy while it is still held and never waits on it'
          ' (the Report lock is NOWAIT); released, a retry applies')
FEED_CLASS = ('E767 A1 5d the class, not the coordinate: a task.archive decide (its apply emits a feed event) vs a Task delete of its'
              ' related Task')
REAPER_ORDER = 'the related-approvals lock precedes the until-task reverts'

SEAT = "    await taskReportLinkService.assertRequesterNotSeat(client, guard, String(row.requester_principal_id));\n"
DECIDER = "    await taskReportLinkService.assertDeciderStanding(client, reportId, guard, reportDeleteDeciderActor(input));\n"

# (name, [(file, anchor, replacement), ...], the exact set of tests that must fail)
LIVE_CONTROLS = [
    ('m1: the apply check is dropped (rule (ii) and the decider standing)', [
        (TARGETS, SEAT + DECIDER, '    void input;\n'),
    ],
     {E762, CONCEALMENT, FAIL_CLOSED, hard('rootOther completed'), hard('rootOther review'),
      parity('opOther archived evidence=false'), parity('opOther archived evidence=true'),
      parity('opOther completed evidence=false'), parity('opOther completed evidence=true'),
      parity('opOther in-progress evidence=true'), parity('opOther review evidence=false'),
      parity('opOther review evidence=true'), parity('opOther todo evidence=true'),
      parity('opOwner archived evidence=false'), parity('opOwner archived evidence=true'),
      parity('opSeat archived evidence=false'), parity('opSeat archived evidence=true'),
      parity('opSeat completed evidence=false'), parity('opSeat completed evidence=true'),
      parity('opSeat in-progress evidence=false'), parity('opSeat in-progress evidence=true'),
      parity('opSeat review evidence=false'), parity('opSeat review evidence=true'),
      parity('opSeat todo evidence=false'), parity('opSeat todo evidence=true'),
      parity('opVerifier archived evidence=false'), parity('opVerifier archived evidence=true'),
      parity('opVerifier completed evidence=false'), parity('opVerifier completed evidence=true'),
      parity('rootOther archived evidence=false'), parity('rootOther archived evidence=true'),
      parity('rootOther completed evidence=false'), parity('rootOther completed evidence=true'),
      parity('rootOther in-progress evidence=true'), parity('rootOther review evidence=false'),
      parity('rootOther review evidence=true'), parity('rootOther todo evidence=true'),
      parity('rootOwner archived evidence=false'), parity('rootOwner archived evidence=true'), RACE_A, RACE_B,
      RACE_C, RULE_II_HIGH, RULE_II_LOW, RULE_II}),
    ('m2: the approval path takes waiting locks instead of NOWAIT', [
        (TARGETS, 'taskReportLinkService.lockForDelete(client, reportId, true)',
         'taskReportLinkService.lockForDelete(client, reportId, false)'),
    ],
     {feed_last('archive', True), feed_last('delete', True), feed_last('verdict', True), RACE_A, RACE_B, RACE_G}),
    ('m3: the Report row is locked before the linked Tasks', [
        (TARGETS, '    const guard = await taskReportLinkService.lockForDelete(client, reportId, true);\n',
         "    await client.query('SELECT id, status, deleted_at FROM reports WHERE id = $1 FOR UPDATE', [row.target_id]);\n"
         '    const guard = await taskReportLinkService.lockForDelete(client, reportId, true);\n'),
    ],
     {RACE_C, RACE_G}),
    ('m4: rule (ii) is dropped (a requester that implements a linked Task)', [
        (TARGETS, SEAT, ''),
    ],
     {E762, CONCEALMENT, RULE_II_HIGH, RULE_II_LOW, RULE_II}),
    ("m5: rule (i) checks the filer's standing, not the decider's", [
        (TARGETS, DECIDER,
         '    void input;\n'
         "    await taskReportLinkService.assertDeciderStanding(client, reportId, guard, { principalId: String(row.requester_principal_id), handle: 'requester',\n"
         "      authorization: { authenticated: true, principalId: String(row.requester_principal_id), handle: 'requester', role: 'user',\n"
         "        scopes: ['tasks:read', 'tasks:write', 'reports:read', 'reports:write'] } as any });\n"),
    ],
     {hard('rootOther in-progress'), hard('rootOwner completed'), hard('rootOwner in-progress'),
      hard('rootOwner review'), parity('opOther in-progress evidence=false'), parity('opOther todo evidence=false'),
      parity('opOwner completed evidence=false'), parity('opOwner completed evidence=true'),
      parity('opOwner in-progress evidence=false'), parity('opOwner in-progress evidence=true'),
      parity('opOwner review evidence=false'), parity('opOwner review evidence=true'),
      parity('opOwner todo evidence=false'), parity('opOwner todo evidence=true'),
      parity('opVerifier in-progress evidence=false'), parity('opVerifier in-progress evidence=true'),
      parity('opVerifier review evidence=false'), parity('opVerifier review evidence=true'),
      parity('opVerifier todo evidence=false'), parity('opVerifier todo evidence=true'),
      parity('rootOther in-progress evidence=false'), parity('rootOther todo evidence=false'),
      parity('rootOwner completed evidence=false'), parity('rootOwner completed evidence=true'),
      parity('rootOwner in-progress evidence=false'), parity('rootOwner in-progress evidence=true'),
      parity('rootOwner review evidence=false'), parity('rootOwner review evidence=true'),
      parity('rootOwner todo evidence=false'), parity('rootOwner todo evidence=true'), RACE_G, RULE_II_HIGH,
      RULE_II_LOW, RULE_II}),
    ('m6: the filing counts a seat on a Task the filer cannot read', [
        (LINKS, '    for (const taskId of linked) {\n      if (!readable.has(taskId)) continue;\n'
                '      if (await isImplementationSeat(this.pool, taskId, filer.principalId)) {',
         '    void readable;\n    for (const taskId of linked) {\n'
         '      if (await isImplementationSeat(this.pool, taskId, filer.principalId)) {'),
    ],
     {E762, CONCEALMENT}),
    ("m7: a decide without the session's facts is given a stand-in root actor", [
        (TARGETS, "  if (!req || typeof req.principalId !== 'string' || !req.principalId) return null;\n",
         "  if (!req || typeof req.principalId !== 'string' || !req.principalId) {\n"
         "    return { principalId: String(input?.deciderPrincipalId), handle: 'decider', root: true,\n"
         "      authorization: { authenticated: true, principalId: String(input?.deciderPrincipalId), handle: 'decider', role: 'admin', scopes: ['root'] } as any };\n"
         '  }\n'),
    ],
     {FAIL_CLOSED}),
    ('c1: a Task delete takes the feed lock before its related approval rows', [
        (TASKS, '    // Feed lock last (card 5752ccb0): the related requests, before the feed row below.\n'
                "    await lockRelatedApprovalsAtTerminal(client, { type: 'task', id });\n", ''),
    ],
     {feed_last('delete', False), FEED_CLASS}),
    ('c2: a completing verdict takes the feed lock before its related approval rows', [
        (ATTEMPTS, "      if (nextStatus === 'completed') {\n"
                   "        await lockRelatedApprovalsAtTerminal(client, { type: 'task', id: String(row.task_id) });\n      }\n",
         '      void lockRelatedApprovalsAtTerminal;\n'),
    ],
     {feed_last('verdict', False)}),
    ('c3: a PATCH into completed or archived takes the feed lock before its related approval rows', [
        (TASKS, "        && !['completed', 'archived'].includes(String(current.status))) {\n"
                "        await lockRelatedApprovalsAtTerminal(client, { type: 'task', id });\n      }\n",
         "        && !['completed', 'archived'].includes(String(current.status))) {\n      }\n"),
    ],
     {feed_last('archive', False)}),
    ('c4: finish of a verification-none Task takes the feed lock before its related approval rows', [
        (ELEMENTS, "      if (task.verification_none === true) await lockRelatedApprovalsAtTerminal(client, { type: 'task', id: task.id });\n",
         '      void lockRelatedApprovalsAtTerminal;\n'),
    ],
     {feed_last('finish of a none Task', False)}),
    ('c5: the owner completion takes the feed lock before its related approval rows', [
        (TASKS, "    await lockRelatedApprovalsAtTerminal(client, { type: 'task', id: taskId });\n"
                '    // Section 8.3: the direct whole-Task completion',
         '    // Section 8.3: the direct whole-Task completion'),
    ],
     {feed_last('owner completion', False)}),
    ('o3: the approval path waits on the Report row (the Tasks stay NOWAIT)', [
        (LINKS, "FOR UPDATE${nowait ? ' NOWAIT' : ''}`, [reportId]", 'FOR UPDATE`, [reportId]'),
    ],
     {RACE_G}),
    ('o5: rule (ii) reads only the first linked Task', [
        (LINKS, 'requesterPrincipalId: string): Promise<void> {\n    for (const taskId of guard.linked) {',
         'requesterPrincipalId: string): Promise<void> {\n    for (const taskId of guard.linked.slice(0, 1)) {'),
    ],
     {RULE_II_HIGH}),
]

UNIT_CONTROLS = [
    ("r: the reaper's until-task reverts run before its related-approvals lock", [
        (REAPER, '  const related = { rows: await lockRelatedApprovalsAtTerminal(client, subject) };\n', ''),
        (REAPER, '  if (related.rows.length === 0) return result;\n  const where',
         '  const related = { rows: await lockRelatedApprovalsAtTerminal(client, subject) };\n'
         '  if (related.rows.length === 0) return result;\n  const where'),
    ], {REAPER_ORDER}),
]

SECTIONS = [(LIVE_SUITE, True, LIVE_CONTROLS), (UNIT_SUITE, False, UNIT_CONTROLS)]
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
    """A named disposable target only: never an unset URL, a default port or a deployment database."""
    url = urlparse(os.environ.get('RELAYHALL_TEST_DB_URL', ''))
    name = unquote(url.path.lstrip('/'))
    local = url.hostname in ('127.0.0.1', 'localhost', '::1') and url.port and re.search('test|contract|fixture', name)
    ci = os.environ.get('CI') == 'true' and url.hostname == 'postgres' and name == 'relayhall_ci'
    if url.scheme not in ('postgres', 'postgresql') or name in ('relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod') \
            or not (local or ci):
        raise SystemExit('RELAYHALL_TEST_DB_URL must name a disposable local test database')


def compiles(copy, out, label):
    with (out / f'{label}-tsc.log').open('w') as log:
        return subprocess.run(['node', 'node_modules/typescript/bin/tsc', '--noEmit', '-p', '.'], cwd=copy / 'backend',
                              stdout=log, stderr=subprocess.STDOUT, timeout=600).returncode == 0


def run_suite(copy, out, label, suite, live):
    report = out / f'{label}.json'
    command = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--runTestsByPath', suite, '--json', f'--outputFile={report}']
    if live:
        command[3:3] = ['--testPathIgnorePatterns=/node_modules/', '-t', SELECT]
    with (out / f'{label}.log').open('w') as log:
        code = subprocess.run(command, cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=1800).returncode
    result = json.loads(report.read_text()) if report.exists() else {}
    # Tests outside the selection are reported pending; the selection is what each control is measured on.
    tests = [a for f in result.get('testResults', []) for a in f.get('assertionResults', []) if a.get('status') != 'pending']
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
    parser.add_argument('--discover', action='store_true',
                        help='report what each control reddens and continue (for writing the must-fail sets)')
    args = parser.parse_args()

    controls = [(suite, live, *control) for suite, live, section in SECTIONS for control in section]
    for _, _, _, edits, _ in controls:
        texts = {}
        for path, anchor, replacement in edits:
            texts[path] = once(texts.get(path, (ROOT / path).read_text()), anchor, replacement)
    sets = [frozenset(c[4]) for c in controls]
    if not args.discover and (len(set(sets)) != len(sets) or any(not s for s in sets)):
        raise SystemExit('every control must declare a non-empty must-fail set that no other control shares')
    if args.describe:
        print(json.dumps([{'control': c[2], 'suite': c[0], 'files': sorted({e[0] for e in c[3]}), 'mustFail': sorted(c[4])}
                          for c in controls], indent=2))
        print(f'{len(controls)} controls, every anchor found exactly once, every must-fail set distinct')
        return

    require_disposable_database()
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='report-delete-drill-'))
    receipts = []
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        if not compiles(copy, out, 'baseline'):
            raise SystemExit('the unmutated copy does not type-check')

        baseline = {}
        for number, (suite, live, section) in enumerate(SECTIONS, start=1):
            code, tests, _ = run_suite(copy, out, f'baseline-{number}', suite, live)
            titles = [t['title'] for t in tests]
            if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
                raise SystemExit(f'baseline is not green: {suite}')
            if len(set(titles)) != len(titles):
                raise SystemExit('two tests share a title, so a declared title would not name one test')
            for _, _, must_fail in section:
                if not set(must_fail) <= set(titles):
                    raise SystemExit(f'a declared test is absent from the suite: {sorted(set(must_fail) - set(titles))}')
            baseline[suite] = titles
            print(f'baseline {suite}: {len(titles)} tests green', flush=True)

        for index, (suite, live, name, edits, must_fail) in enumerate(controls, start=1):
            originals = apply(copy, edits)
            try:
                if not compiles(copy, out, f'control-{index}'):
                    raise SystemExit(f'control does not compile, so it proves nothing: {name}')
                code, tests, suite_messages = run_suite(copy, out, f'control-{index}', suite, live)
            finally:
                for path, text in originals.items():
                    (copy / path).write_text(text)
            failed = {t['title'] for t in tests if t['status'] == 'failed'}
            messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(
                m for t in tests if t['status'] == 'failed' for m in t.get('failureMessages', [])))
            semantic = code != 0 and [t['title'] for t in tests] == baseline[suite] and failed == set(must_fail) \
                and all('expect(' in '\n'.join(t.get('failureMessages', [])) for t in tests if t['status'] == 'failed') \
                and not re.search(r'TS\d{4}|SyntaxError|Test suite failed to run|Exceeded timeout|ECONNREFUSED',
                                  messages + suite_messages)
            receipts.append({'control': name, 'suite': suite, 'files': sorted({e[0] for e in edits}), 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': semantic})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if semantic else 'MISS'} {name} -> {sorted(failed)}", flush=True)
            if not semantic and not args.discover:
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
