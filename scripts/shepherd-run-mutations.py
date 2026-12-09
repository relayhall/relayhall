#!/usr/bin/env python3
"""Mutation drill for the Shepherd run (TRM Shepherd execution delta v2, owner
rulings E1190/E1194, section 7.2, with binding condition C1 of Verifier Report
63621880).

Each control withdraws ONE guard in a DISPOSABLE COPY of the tree, runs the
act-cap census (src/__tests__/shepherdRunActCap.test.ts, no database) and the
live suite (src/__tests__/shepherdRunLive.test.ts, a REAL disposable
PostgreSQL through the production routers, /mcp and the real CLI), and
requires the run to go red at EXACTLY its predeclared set of tests, by an
assertion (never a compile error, a suite that failed to run, or a jest
timeout). The controls are the section 7.2 mutants and C1's:

  - the shepherd-agent arm without "the parent is the current Shepherd";
  - `release` back in the shepherd-bound ceiling;
  - the act cap admitting `/roles`;
  - the act cap admitting a `roleProfiles` PATCH;
  - a run's re-arm admitted from `stuck`;
  - a NULL Warrant scope ceiling accepted in the arm, and at mint;
  - the Warrant holder check dropped from the arm, and from the mint;
  - C1: a run's re-arm admitted on a claimed To Do Task;
  - Verifier V-53 B1: a requested Agent life no longer bounded by the board
    default under a Warrant with no age limit;
  - card 59a908da (E1253, raise effort only): the raise-only guard dropped,
    its comparison inverted, an equal effort refused, the current effort read
    from the Task thinking alone, an unset effort ranked above every level,
    and the guard widened to every caller (E1254).

The source tree is never edited: its bytes are fingerprinted before and after.
The suites create their own principals and Tasks with random handles, so the
runs share one database; nothing here creates, drops or restores a database.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/shepherd-run-mutations.py --output-dir /tmp/shepherd-run-drill
  python3 scripts/shepherd-run-mutations.py --describe   # checks every anchor, no database
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
SUITES = ['src/__tests__/shepherdRunActCap.test.ts', 'src/__tests__/shepherdRunLive.test.ts',
          'src/__tests__/shepherdEffortRaise.test.ts']
GUARD = 'backend/src/utils/verificationGuardSql.ts'
AUTHZ = 'backend/src/services/AuthorizationService.ts'
CAP = 'backend/src/services/ExplicitTaskActionCaps.ts'
TASKS = 'backend/src/services/TaskManagerDB.ts'
WARRANT = 'backend/src/services/WarrantService.ts'
EFFORT = 'backend/src/utils/shepherdEffortRaise.ts'
SOURCES = [GUARD, AUTHZ, CAP, TASKS, WARRANT, EFFORT]
NOT_AN_ASSERTION = re.compile(r'Exceeded timeout|Cannot find module|SyntaxError|TypeError: .* is not a function|TS\d{4}')

# Tests, by title (jest's assertionResults title: the test's own name, without its describe block).
ARM_PARENT = 'S4 arm refuses when the parent is no longer the Shepherd'
ARM_HOLDER = 'S4 arm refuses a Warrant held by anyone but the Connector Shepherd'
ARM_CEILING = 'S4 arm refuses a NULL ceiling and a ceiling without tasks:shepherd'
CEILING_UNIT = 'a shepherd-bound Agent: read and shepherd only, never release'
MINT_HOLDER = "S4 mint: a Warrant held by the minter's parent Account is WARRANT_NOT_FOUND"
MINT_NULL = 'S4 mint: a NULL ceiling or one without tasks:shepherd is SHEPHERD_WARRANT_SCOPE_REQUIRED'
REARM_STUCK = ('S4 rearm: from a Verifier-escalated stuck, a review-exhaustion stuck and in-progress it is '
               'SHEPHERD_RUN_REARM_TODO_ONLY with status unchanged')
REARM_BUDGET = 'S4 rearm: from To Do with the budget spent the server sets stuck and answers RUN_RETRIES_EXHAUSTED'
REARM_C1 = 'S4 rearm (C1): claimed todo Task: rearm refused, Assignee and retry count unchanged'
MINT_LENGTHEN = 'S4 mint: maxAgeHours never lengthens an Agent past the default under a Warrant with no age limit (V-53 B1)'
PLANES = 'S4 planes: claim, finish, verify, approve, release, roles and grants are refused to a Shepherd run over REST, MCP and CLI'
REFUSALS = ('S4 refusals: roleProfiles, effort, executionProfile, status PATCHes, loose stream bodies, recover, guide and '
            'another Task are SHEPHERD_RUN_ACT_REFUSED with nothing written')
CENSUS = 'over every mounted non-read route, a Shepherd run is admitted at EXACTLY the eight allowlisted targets'
CLASSIFY = 'every route the point stage classifies as a Shepherd act refuses a run unless it is allowlisted'
ROLES_UNIT_B1 = 'refused: roles naming its own Connector as Verifier (the B1 scenario)'
ROLES_UNIT_SHEPHERD = 'refused: roles naming a Shepherd'
ROLES_MW = 'the Verifier set to its own Connector: 403 SHEPHERD_RUN_ACT_REFUSED, the handler never runs'
ROLE_PROFILES_UNIT = 'refused: PATCH roleProfiles'
ROLE_PROFILES_B3 = 'refused: PATCH roleProfiles.implementer effort (the S2 B3 shape)'
ROLE_PROFILES_B3_MODEL = 'refused: PATCH roleProfiles.implementer model and effort'
DISPLAY = 'the dashboard display hint asks the same cap first'
ACTS = 'S4 acts: arm, park, rearm in both forms, model/thinking and guidance over REST and MCP pass on the bound Task'
MERGE = 'S4 merge (B2): a model/thinking PATCH by the run keeps the execution Service, descriptor and implementer profile'
RAISE_REST = ('E1253 REST: a Shepherd run raises effort, keeps it equal, and is SHEPHERD_EFFORT_LOWER_REFUSED lowering it '
              'with nothing written')
RAISE_CURRENT = 'E1253 current effort: the implementer profile effort, else the Task thinking; an unset effort ranks below none'
RAISE_PLANES = 'E1253 MCP and CLI: a Shepherd run raises and keeps effort; lowering is SHEPHERD_EFFORT_LOWER_REFUSED'
ORDER_UNIT = 'follows the one effort list: every later level is a raise, every earlier one a lowering'
EQUAL_UNIT = 'equal is not a lowering'
UNSET_UNIT = 'an unset current effort ranks below none, so any level is a raise; clearing a set effort is a lowering'
LEGACY_UNIT = 'a stored value outside the list fails closed: nothing is a raise over it'
RAISE_CONTROLS = 'E1253 controls: a person Shepherd, the Connector Shepherd itself and the Task owner may lower effort'

# (name, file, anchor, replacement, the exact set of tests that must fail).
CONTROLS = [
    ('arm without parent = current Shepherd', GUARD,
     "        AND sa_a.parent_principal_id = sa_t.shepherd_principal_id\n", "", {ARM_PARENT}),
    ('release back in the shepherd-bound ceiling', AUTHZ,
     "if (boundTaskRole === 'shepherd') return action === 'read' || action === 'shepherd';",
     "if (boundTaskRole === 'shepherd') return action === 'read' || action === 'shepherd' || action === 'release';",
     {CEILING_UNIT}),
    ('the act cap admits /roles', CAP,
     "  if (method === 'PATCH' && path === task) return isShepherdRunPatch(body);",
     "  if (method === 'PATCH' && path === `${task}/roles`) return true;\n"
     "  if (method === 'PATCH' && path === task) return isShepherdRunPatch(body);",
     {CENSUS, CLASSIFY, ROLES_UNIT_B1, ROLES_UNIT_SHEPHERD, ROLES_MW, DISPLAY, PLANES}),
    ('the act cap admits a roleProfiles PATCH', CAP,
     "export const SHEPHERD_RUN_PATCH_KEYS: readonly string[] = ['autoStart', 'model', 'thinking'];",
     "export const SHEPHERD_RUN_PATCH_KEYS: readonly string[] = ['autoStart', 'model', 'thinking', 'roleProfiles'];",
     {ROLE_PROFILES_UNIT, ROLE_PROFILES_B3, ROLE_PROFILES_B3_MODEL, REFUSALS}),
    ('a run re-arms from stuck', TASKS,
     "&& (status !== 'todo' || row.owner_principal_id !== null)) {",
     "&& ((status !== 'todo' && status !== 'stuck') || row.owner_principal_id !== null)) {",
     {REARM_STUCK, REARM_BUDGET}),
    ('a NULL ceiling accepted in the arm', GUARD,
     "return `(${warrantAlias}.ceiling_scopes IS NOT NULL AND ${warrantAlias}.ceiling_scopes ? 'tasks:shepherd')`;",
     "return `(${warrantAlias}.ceiling_scopes IS NULL OR ${warrantAlias}.ceiling_scopes ? 'tasks:shepherd')`;",
     {ARM_CEILING}),
    ('a NULL ceiling accepted at mint', WARRANT,
     "if (shepherdMint && (rawCeilingScopes === null || !Array.isArray(rawCeilingScopes)",
     "if (shepherdMint && rawCeilingScopes !== null && (!Array.isArray(rawCeilingScopes)",
     {MINT_NULL}),
    ('the arm without the Warrant holder check', GUARD,
     "        AND sa_w.holder_principal_id = sa_s.id\n", "", {ARM_HOLDER}),
    ('the mint without the Warrant holder check', WARRANT,
     "      if (shepherdMint && holderId !== input.actingPrincipalId) {",
     "      if (shepherdMint && holderId !== input.actingPrincipalId && holderId !== actingParent) {",
     {MINT_HOLDER}),
    ('V-53 B1: a requested Agent life is not bounded by the default', WARRANT,
     "  const bound = warrantHours ?? AGENT_CREDENTIAL_DEFAULT_MAX_AGE_HOURS;\n  return Math.min(bound, requestedHours);",
     "  void AGENT_CREDENTIAL_DEFAULT_MAX_AGE_HOURS;\n  return warrantHours === undefined ? requestedHours : Math.min(warrantHours, requestedHours);",
     {MINT_LENGTHEN}),
    ('C1: a run re-arms a claimed To Do Task', TASKS,
     "&& (status !== 'todo' || row.owner_principal_id !== null)) {",
     "&& (status !== 'todo')) {",
     {REARM_C1}),
    ('E1253: the raise-only guard dropped', TASKS,
     "        if (effortLowered(currentEffort, enforcedShepherdEffort)) {",
     "        if (false && effortLowered(currentEffort, enforcedShepherdEffort)) {",
     {RAISE_REST, RAISE_CURRENT, RAISE_PLANES}),
    ('E1253: the effort comparison inverted', EFFORT,
     "  return effortRank(requested) < effortRank(current);",
     "  return effortRank(requested) > effortRank(current);",
     {ORDER_UNIT, UNSET_UNIT, LEGACY_UNIT, RAISE_REST, RAISE_CURRENT, RAISE_PLANES, ACTS, MERGE}),
    ('E1253: an equal effort refused', EFFORT,
     "  return effortRank(requested) < effortRank(current);",
     "  return effortRank(requested) <= effortRank(current);",
     {ORDER_UNIT, EQUAL_UNIT, RAISE_REST, RAISE_PLANES}),
    ('E1253: the current effort read from the Task thinking alone', TASKS,
     "        const currentEffort = profile.rows[0]?.effort || current.thinking_budget || null;",
     "        const currentEffort = (profile ? current.thinking_budget : null) || null;",
     {RAISE_CURRENT}),
    ('E1253: an unset effort ranked above every level', EFFORT,
     "const UNSET_RANK = -1;",
     "const UNSET_RANK = 99;",
     {UNSET_UNIT, RAISE_CURRENT}),
    ('E1253 (E1254): the raise-only guard widened to every caller', TASKS,
     "      const shepherdRunEffort = isShepherdRunLink(actor?.authorization?.delegation?.links?.[0])\n"
     "        ? rawRequestedEffort : undefined;",
     "      const shepherdRunEffort = (true || isShepherdRunLink(actor?.authorization?.delegation?.links?.[0]))\n"
     "        ? rawRequestedEffort : undefined;",
     {RAISE_CONTROLS}),
]


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fingerprint() -> dict:
    return {str(p.relative_to(ROOT)): sha(p) for p in (ROOT / 'backend/src').rglob('*') if p.is_file()}


def check_anchors(base: Path) -> None:
    for name, rel, old, new, expected in CONTROLS:
        text = (base / rel).read_text(encoding='utf-8')
        if text.count(old) != 1:
            raise RuntimeError(f'anchor for {name!r} occurs {text.count(old)} times in {rel}')
        if old == new or not expected:
            raise RuntimeError(f'control {name!r} changes nothing or names no test')


def disposable(raw: str) -> None:
    url = urlparse(raw)
    name = unquote(url.path.lstrip('/'))
    local = url.hostname in ('127.0.0.1', 'localhost', '::1') and re.search(r'test|contract|fixture', name)
    ci = os.environ.get('CI') == 'true' and url.hostname == 'postgres' and name == 'relayhall_ci'
    if url.scheme not in ('postgres', 'postgresql') or name in ('relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod') \
            or not (local or ci):
        raise RuntimeError('Refusing a non-disposable database target')


def run_suites(copy: Path, out: Path, label: str, env: dict) -> dict:
    report = out / f'{label}.json'
    cmd = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--forceExit', '--testPathIgnorePatterns=/node_modules/',
           '--runTestsByPath', *SUITES, f'--cacheDirectory={out / "jest-cache"}', '--json', f'--outputFile={report}']
    with (out / f'{label}.log').open('w', encoding='utf-8') as log:
        subprocess.run(cmd, cwd=copy / 'backend', env=env, stdout=log, stderr=subprocess.STDOUT, check=False)
    return json.loads(report.read_text(encoding='utf-8'))


def outcomes(data: dict) -> dict:
    # A suite that failed to run (a mutant that does not compile) proves nothing: refuse it by name.
    if data.get('numRuntimeErrorTestSuites', 0) or not data.get('numTotalTests'):
        messages = ' '.join(r.get('message', '') for r in data.get('testResults', []))[:400]
        raise RuntimeError(f'a suite did not run: {messages}')
    found = {}
    for result in data.get('testResults', []):
        for case in result.get('assertionResults', []):
            if case['title'] in found:
                raise RuntimeError(f'two tests share the title {case["title"]!r}')
            found[case['title']] = (case['status'], ' '.join(case.get('failureMessages') or []))
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir')
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--learn', action='store_true', help='report every control without stopping (never a pass)')
    args = parser.parse_args()
    check_anchors(ROOT)
    if args.describe:
        for name, rel, _old, _new, expected in CONTROLS:
            print(f'{name}  [{rel}]  -> {len(expected)} test(s)')
        print(f'{len(CONTROLS)} controls, every anchor found exactly once')
        return 0
    if not args.output_dir:
        parser.error('--output-dir is required unless --describe')
    raw = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    disposable(raw)
    out = Path(args.output_dir).resolve()
    out.mkdir(mode=0o700, parents=True, exist_ok=False)
    before = fingerprint()
    copy = out / 'private-copy'
    copy.mkdir()
    tracked = subprocess.check_output(['git', 'ls-files', '-z'], cwd=ROOT).decode().split('\0')
    for rel in filter(None, tracked):
        source = ROOT / rel
        if source.is_file():
            (copy / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, copy / rel)
    # The working tree's own edits to the files the drill reads (a lane runs it before committing).
    for rel in SOURCES + ['backend/' + s for s in SUITES]:
        (copy / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / rel, copy / rel)
    (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
    check_anchors(copy)
    env = {k: v for k, v in os.environ.items() if not k.startswith(('DB_', 'PG')) and k != 'DATABASE_URL'}
    env.update(RELAYHALL_TEST_DB_URL=raw, NODE_ENV='test')
    receipts = []
    try:
        baseline = outcomes(run_suites(copy, out, 'baseline', env))
        all_tests = set(baseline)
        red = sorted(t for t, (status, _m) in baseline.items() if status != 'passed')
        if red:
            raise RuntimeError(f'baseline is not green: {red}')
        for name, _rel, _old, _new, expected in CONTROLS:
            unknown = expected - all_tests
            if unknown:
                raise RuntimeError(f'control {name!r} names tests the suites do not have: {sorted(unknown)}')
        for index, (name, rel, old, new, expected) in enumerate(CONTROLS, start=1):
            path = copy / rel
            original = path.read_bytes()
            path.write_bytes(path.read_text(encoding='utf-8').replace(old, new, 1).encode('utf-8'))
            try:
                found = outcomes(run_suites(copy, out, f'control-{index:02d}', env))
            finally:
                path.write_bytes(original)
            failed = {t for t, (status, _m) in found.items() if status == 'failed'}
            passed = {t for t, (status, _m) in found.items() if status == 'passed'}
            bad = [t for t in failed if NOT_AN_ASSERTION.search(found[t][1])]
            exact = failed == expected and passed == all_tests - expected and not bad
            receipts.append({'control': name, 'file': rel, 'expected': sorted(expected), 'failed': sorted(failed),
                             'notAnAssertion': sorted(bad), 'exact': exact})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2), encoding='utf-8')
            print(('EXACT ' if exact else 'MISMATCH ') + name, flush=True)
            if not exact and not args.learn:
                raise RuntimeError(f'control {name!r}: expected {sorted(expected)}, failed {sorted(failed)}, '
                                   f'not an assertion {sorted(bad)}')
        restored = outcomes(run_suites(copy, out, 'restored', env))
        if sorted(t for t, (s, _m) in restored.items() if s == 'passed') != sorted(all_tests):
            raise RuntimeError('the restored copy is not green')
    finally:
        shutil.rmtree(copy, ignore_errors=True)
    if fingerprint() != before:
        raise RuntimeError('the source tree changed during the drill')
    if args.learn:
        print('LEARN run: receipts written, no verdict')
        return 1
    (out / 'receipt.json').write_text(json.dumps({
        'status': 'PASS', 'controls': receipts, 'baseline': len(all_tests), 'restored': len(all_tests),
        'sourceUnchanged': True, 'scriptSha256': sha(Path(__file__)),
    }, indent=2), encoding='utf-8')
    print(f'PASS: {len(all_tests)} baseline/restored and {len(CONTROLS)} exact controls; source unchanged')
    return 0


if __name__ == '__main__':
    sys.exit(main())
