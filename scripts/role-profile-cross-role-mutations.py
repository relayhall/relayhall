#!/usr/bin/env python3
"""Mutation drill for E1190 S5 / da785162 cross-role execution profile guard
on both Task create (POST /tasks) and Task edit (PATCH /tasks/:id).

Each control mutates literal anchors in a disposable copy of the tree, runs
`backend/src/__tests__/taskRoleProfileCrossRoleLive.test.ts` against a real
disposable PostgreSQL 16 database, and verifies that the suite fails at
EXACTLY the declared set of assertions (semantic failures only, never a compile
error or crashed fixture). Source tree bytes are fingerprinted before and after.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \
    python3 scripts/role-profile-cross-role-mutations.py --output-dir /tmp/cross-role-drill
  python3 scripts/role-profile-cross-role-mutations.py --describe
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
SUITE = 'src/__tests__/taskRoleProfileCrossRoleLive.test.ts'
GUARD = 'backend/src/utils/roleProfileEditGuard.ts'
ROUTE = 'backend/src/routes/tasks.ts'

# Full assertion names (ancestorTitles joined with ' > ' + ' > ' + title)
IMPL_PATCH_SUITE = 'implementer Agent: its own profile only'
IMPL_PATCH_VER = f'{IMPL_PATCH_SUITE} > the Verifier profile is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited'
IMPL_PATCH_SHEP = f'{IMPL_PATCH_SUITE} > the Shepherd profile is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited'
IMPL_PATCH_BOTH = f'{IMPL_PATCH_SUITE} > its own profile beside the Verifier profile is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited'
IMPL_PATCH_CONN = f'{IMPL_PATCH_SUITE} > the Verifier Connector is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited'

V57_SUITE = 'V-57 C1: an Agent bound to the Task with no role (bound_task_role NULL)'
V57_VER = f'{V57_SUITE} > the Verifier profile is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited'
V57_SHEP = f'{V57_SUITE} > the Shepherd profile is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited'
V57_IMPL = f'{V57_SUITE} > the implementer profile is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited'
V57_TOP = f'{V57_SUITE} > the implementer model/thinking fields is refused 403 ROLE_PROFILE_OTHER_ROLE, nothing written, audited'

OTHER_TASK = 'an Agent bound to another Task > cannot edit any profile of this Task, nothing written'

PEOPLE_SUITE = 'people keep their edit rights'
PEOPLE_OWNER = f'{PEOPLE_SUITE} > the Project owner (login session)'
PEOPLE_ACCT = f"{PEOPLE_SUITE} > the Task's account owner (login session)"
PEOPLE_ADMIN = f'{PEOPLE_SUITE} > an administrator (login session)'
PEOPLE_CONN = f"{PEOPLE_SUITE} > the owner's own Connector credential (not an Agent) on every plane"

CREATE_SUITE = 'da785162: creating a new Task applies the same own-role rule'
CREATE_IMPL_VER = f'{CREATE_SUITE} > da785162 implementer create negative: roleProfiles.verifier is refused 403 ROLE_PROFILE_OTHER_ROLE across planes, writes no Task, audited'
CREATE_IMPL_MIXED = f'{CREATE_SUITE} > da785162 implementer create negative: roleProfiles.shepherd, implementer+verifier, and verifier Connector are refused 403 ROLE_PROFILE_OTHER_ROLE'
CREATE_IMPL_POS = f'{CREATE_SUITE} > da785162 implementer create positive: plain Task and implementer-only profile are created across planes'
CREATE_ROLELESS = f'{CREATE_SUITE} > da785162 roleless create: plain Task succeeds, any profile key is refused 403 ROLE_PROFILE_OTHER_ROLE'
CREATE_PEOPLE = f'{CREATE_SUITE} > da785162 people and non-Agent Connectors keep full create rights with verifier and shepherd profiles'

CONTROLS = [
    ('da785162: POST /tasks omits refuseCrossRoleProfileEdit(req, { create: true })', [
        (ROUTE,
         "    await refuseCrossRoleProfileEdit(req, { create: true });\n",
         ""),
    ], {CREATE_IMPL_VER, CREATE_IMPL_MIXED, CREATE_ROLELESS}),

    ('da785162: crossRoleProfileCreate runs sameTask=false and blocks an implementer Agent from its own profile on create', [
        (GUARD,
         "  const sameTask = 'create' in scope\n    ? true\n",
         "  const sameTask = 'create' in scope\n    ? false\n"),
    ], {CREATE_IMPL_POS, CREATE_IMPL_MIXED}),

    ('E1190 S5: PATCH /tasks/:id omits refuseCrossRoleProfileEdit(req)', [
        (ROUTE,
         "    await refuseCrossRoleProfileEdit(req);\n",
         ""),
    ], {IMPL_PATCH_VER, IMPL_PATCH_SHEP, IMPL_PATCH_BOTH, IMPL_PATCH_CONN, V57_VER, V57_SHEP, V57_IMPL, V57_TOP}),

    ('V-57 C1: an Agent with null/foreign role is allowed instead of failing closed', [
        (GUARD,
         "    return false; // another Task, no bound role, or an unknown role: fail closed",
         "    return true;"),
    ], {V57_VER, V57_SHEP, V57_IMPL, V57_TOP, CREATE_ROLELESS}),

    ('S5 / da785162: cross-role refusal skips the denied task.role_profile.edit audit row', [
        (ROUTE,
         """  await auditService.record({
    action: 'task.role_profile.edit', actor: auditActorFromRequest(authReq), outcome: 'denied',
    resourceType: 'task', resourceId: isCreate ? null : String(req.params.id ?? ''),
    metadata: { refusal: 'ROLE_PROFILE_OTHER_ROLE', field: refusal.field, profileRole: refusal.profileRole, agentRole: refusal.agentRole, ...(subjectLabel === 'Automation Connector' ? { automationConnector: true } : {}) },
  }).catch(() => undefined);\n""",
         ""),
    ], {IMPL_PATCH_VER, IMPL_PATCH_SHEP, IMPL_PATCH_BOTH, IMPL_PATCH_CONN, V57_VER, V57_SHEP, V57_IMPL, V57_TOP,
        CREATE_IMPL_VER, CREATE_IMPL_MIXED, CREATE_ROLELESS}),

    ('human callers (people) are mistakenly subjected to the Agent cross-role guard', [
        (ROUTE,
"  if (acting?.kind !== 'agent') {\n    const marked = await ensureCallerAutomationMark(authReq);\n    if (!marked || !authReq.principal?.id) return;\n    if (!crossRoleProfileCreate({ kind: 'agent', boundTaskId: null, boundTaskRole: null }, req.body)) {\n      return;\n    }\n    subjectLabel = 'Automation Connector';\n    const taskId = String(req.params.id ?? '');\n    const boundRole = isCreate ? null : await connectorRoleOnTask(taskId, authReq.principal.id);\n    subjectLink = {\n      kind: 'agent',\n      boundTaskId: isCreate ? null : taskId,\n      boundTaskRole: boundRole,\n    } as typeof acting;\n  }",
"  if (acting?.kind !== 'agent') {\n    const marked = await ensureCallerAutomationMark(authReq);\n    if (marked && authReq.principal?.id) {\n      if (!crossRoleProfileCreate({ kind: 'agent', boundTaskId: null, boundTaskRole: null }, req.body)) {\n        return;\n      }\n      subjectLabel = 'Automation Connector';\n      const taskId = String(req.params.id ?? '');\n      const boundRole = isCreate ? null : await connectorRoleOnTask(taskId, authReq.principal.id);\n      subjectLink = {\n        kind: 'agent',\n        boundTaskId: isCreate ? null : taskId,\n        boundTaskRole: boundRole,\n      } as typeof acting;\n    } else if (acting?.kind === 'service') {\n      return;\n    }\n  }"),
        (GUARD,
         "  if (!acting || acting.kind !== 'agent') return null;",
         "  if (acting?.kind === 'service') return null;\n  if (!acting || acting.kind === 'human') acting = { kind: 'agent', boundTaskId: null, boundTaskRole: null };"),
    ], {PEOPLE_OWNER, PEOPLE_ACCT, PEOPLE_ADMIN, CREATE_PEOPLE}),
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


def full_name(assertion):
    ancestors = assertion.get('ancestorTitles') or []
    return ' > '.join([*ancestors, assertion['title']])


def run_suite(copy, out, label):
    report = out / f'{label}.json'
    command = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
               '--runTestsByPath', SUITE, '--json', f'--outputFile={report}']
    with (out / f'{label}.log').open('w') as log:
        code = subprocess.run(command, cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=900).returncode
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [a for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = ' '.join(str(f.get('message', '')) for f in result.get('testResults', []))
    return code, tests, re.sub(r'\x1b\[[0-9;]*m', '', suite_messages)


def apply(copy, edits):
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
    copy = Path(tempfile.mkdtemp(prefix='cross-role-drill-'))
    receipts = []
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        code, tests, _ = run_suite(copy, out, 'baseline')
        names = [full_name(t) for t in tests]
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        if len(set(names)) != len(names):
            raise SystemExit('two tests share a fullName, so a declared name would not name one test')
        for _, _, must_fail in CONTROLS:
            if not set(must_fail) <= set(names):
                raise SystemExit(f'a declared test is absent from the suite: {sorted(set(must_fail) - set(names))}')

        for index, (name, edits, must_fail) in enumerate(CONTROLS, start=1):
            originals = apply(copy, edits)
            try:
                code, tests, suite_messages = run_suite(copy, out, f'control-{index}')
            finally:
                for path, text in originals.items():
                    (copy / path).write_text(text)
            failed = {full_name(t) for t in tests if t['status'] == 'failed'}
            messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(
                m for t in tests if t['status'] == 'failed' for m in t.get('failureMessages', [])))
            semantic = code != 0 and [full_name(t) for t in tests] == names and failed == set(must_fail) \
                and all('expect(' in '\n'.join(t.get('failureMessages', [])) for t in tests if t['status'] == 'failed') \
                and not re.search(r'TS\d{4}|SyntaxError|Test suite failed to run|Exceeded timeout|ECONNREFUSED',
                                  messages + suite_messages)
            receipts.append({'control': name, 'files': sorted({e[0] for e in edits}), 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': semantic})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if semantic else 'MISS'} {name} -> {len(failed)} failed", flush=True)
            if not semantic:
                raise SystemExit(f'control did not fail at its declared assertions: {name}\nexpected={sorted(must_fail)}\ngot={sorted(failed)}')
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
