#!/usr/bin/env python3
"""Mutation drill for the Task authorization planner-cost gate (card 9b761f09).

`backend/src/__tests__/authorizationPlannerCostLive.test.ts` seeds a
production-sized board in a rolled-back transaction and pins the planner cost
of every Task point decision. Each control below edits ONE literal anchor in a
disposable copy of the tree, runs that suite against a REAL disposable
PostgreSQL, and requires it to go red at exactly the predeclared set of tests,
for an assertion (not a compile error, a timeout or a crashed fixture):

  - the verifier-agent arm is rendered per Task row again (the board list pays
    it per row);
  - the three point decisions filter their candidates as `id::text = ANY(text[])`
    again (no index serves it, so the estimate grows with the Tasks on the
    board): the flat test reddens. Depending on the schema/statistics of the
    seeded board, the point estimate sits near `jit_above_cost` (100000; 88925
    originally, 100608 after later migrations); if the control's own receipt
    reaches `jit_above_cost`, the three JIT tests redden too and are admitted
    only when that receipt confirms an estimate at or over `jit_above_cost`;
  - the arm admits every Task its Agent is eligible on, not only the bound one
    (a cheap plan that no longer decides what it must);
  - the uuid candidate filter accepts spellings the text comparison rejected;
  - the arm carries a one-time cost grown over the principals (the planner
    costs it, a false guard keeps it from executing): the list test's backstop
    must catch it. On a board large enough that this pushes a point estimate to
    jit_above_cost, the three JIT tests redden too; they are admitted only when
    the control's own receipt shows such an estimate.

The source tree is never edited: its bytes are fingerprinted before and after.

The drill brings its own database (machinery queue 9b761f09, V-96). Every
estimate is costed against the statistics of the whole database, so rows that
earlier drills left in a shared one moved the results (some 1100 extra Tasks
push control 2 over jit_above_cost and redden the three JIT tests too). So the named database
is copied aside, a fresh database is migrated as a template, and every run
(baseline and each control) gets a new copy of that template under the named
database's name; the original comes back at the end. The drill therefore gives
the same verdicts alone on a fresh database and after any other drill, and does
not have to run last.

Each run gets one of three verdicts (card 696f3bb8):
  RED           the suite ran every test, and exactly the declared tests failed,
                each at an expect().
  MISS          the suite ran every test to an assertion, and the failed set is
                not the declared set (none failed, or others did).
  INCONCLUSIVE  the suite did not reach the declared assertions: a hook or test
                outlived its budget, the source did not compile, the suite did
                not load, the database was unreachable, a test failed by a
                thrown error rather than an assertion, or the runner itself ran
                out of time. That is no verdict on the control, so it is never
                reported as a MISS; the drill still fails (exit status 3).

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/authorization-planner-cost-mutations.py --output-dir /tmp/planner-cost-drill
  python3 scripts/authorization-planner-cost-mutations.py --describe   # checks every anchor, no database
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
SUITE = 'src/__tests__/authorizationPlannerCostLive.test.ts'
GUARD = 'backend/src/utils/verificationGuardSql.ts'
REPOSITORY = 'backend/src/services/AuthorizationRepository.ts'

SIZED = 'PC the board is production-sized at step 1, Tasks double at step 2, principals double at step 3'
DECIDES = 'PC the fixture decisions are the expected ones (the arm still admits, and only on its own Task)'
FILTER = 'PC the uuid candidate filter matches exactly the rows the text comparison matched'
UNDER_JIT = 'PC every point decision plans under jit_above_cost with JIT on'
NO_JIT = 'PC no point decision executes with JIT'
FLAT = 'PC the point estimate does not grow with the Tasks on the board'
LIST = 'PC the verifier-agent arm adds a one-time cost to a board list, not a cost per Task'
LINEAR = 'PC doubling the principals grows a point estimate at most linearly and keeps it under jit_above_cost'
SUITE_TITLES = {SIZED, DECIDES, FILTER, UNDER_JIT, NO_JIT, FLAT, LIST, LINEAR}

# (name, file, anchor, replacement, the exact set of tests that must fail, occurrences of the anchor)
CONTROLS = [
    ('the verifier-agent arm is rendered per Task row again', GUARD,
     'export function verifierAgentArmSql(taskId: string, principal: string): string {\n  return `',
     'export function verifierAgentArmSql(taskId: string, principal: string): string {\n'
     '  return verifierAgentEligibleSql(taskId, principal); `',
     {LIST}, 1),
    ('the point decisions filter candidates as text again', REPOSITORY,
     'WHERE ${resource.id} = ANY($1::uuid[])',
     'WHERE ${resource.id}::text = ANY($1::text[])',
     {FLAT}, 3),
    ('the arm admits every Task its Agent is eligible on', GUARD,
     'return `${taskId} IN (SELECT va_x.bound_task_id FROM principals va_x',
     'return `${taskId} IS NOT NULL AND EXISTS (SELECT va_x.bound_task_id FROM principals va_x',
     {DECIDES}, 1),
    ('the uuid candidate filter accepts any letter case', REPOSITORY,
     '-[0-9a-f]{12}$/;',
     '-[0-9a-f]{12}$/i;',
     {FILTER}, 1),
    ('the arm carries a one-time cost grown over the principals', GUARD,
     'return `${taskId} IN (SELECT va_x.bound_task_id FROM principals va_x',
     "return `(now() < '2000-01-01'::timestamptz AND (SELECT count(*) FROM principals m5a, generate_series(1, 5000) m5g) >= 0)"
     ' OR ${taskId} IN (SELECT va_x.bound_task_id FROM principals va_x',
     {LIST}, 1),
    ('a point predicate crosses jit_above_cost even on the fresh fixture', REPOSITORY,
     'WHERE ${resource.id} = ANY($1::uuid[])',
     "WHERE (${resource.id} = ANY($1::uuid[]) AND (now() > '2000-01-01'::timestamptz OR (now() < '2000-01-01'::timestamptz AND (SELECT count(*) FROM principals pj_a, generate_series(1, 10000) pj_g) >= 0)))",
     {UNDER_JIT, NO_JIT, LINEAR}, 3),
    ('the fixture size check catches a shrunk board step', 'backend/' + SUITE,
     'tasks: 3400',
     'tasks: 500',
     {SIZED}, 1),
]
# Tests a control may ALSO redden, admitted only when its own receipt shows a point estimate at or over
# jit_above_cost (every one of these then fails by its own definition): never a tolerance, an observation.
OVER_JIT_ALSO = {
    'the point decisions filter candidates as text again': {UNDER_JIT, NO_JIT, LINEAR},
    'the arm carries a one-time cost grown over the principals': {UNDER_JIT, NO_JIT, LINEAR},
}

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')

# Signatures of a run that never reached its assertions.
NOT_MEASURED = (
    ('a hook or test outlived its budget', r'Exceeded timeout'),
    ('the source did not compile', r'TS\d{4}'),
    ('a syntax error', r'SyntaxError'),
    ('the suite did not load', r'Test suite failed to run'),
    ('the database was unreachable', r'ECONNREFUSED'),
)
# The whole suite on a saturated runner: the board seed and its EXPLAIN ANALYZE
# passes take minutes under load.
SUITE_RUN_TIMEOUT_SECONDS = 1800
INCONCLUSIVE_EXIT = 3


def exactly(text, anchor, replacement, count=1):
    found = text.count(anchor)
    if found != count:
        raise SystemExit(f'anchor matched {found} times, expected {count}: {anchor[:100]!r}')
    return text.replace(anchor, replacement)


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


# Every table the suite seeds (inside a transaction it rolls back). The rolled-back
# rows stay behind as dead tuples, which inflate the planner's page estimates, so a
# later run would cost more than an earlier one on the same database and a control
# could read MISS or RED for the environment, not for the mutation. Each run now gets
# a fresh copy of the template, so there are none; the VACUUM (ANALYZE) still gives
# every seeded table, also those the suite does not ANALYZE itself, the same
# statistics before every run.
SEEDED_TABLES = ('principals', 'principal_credentials', 'access_profiles', 'access_profile_versions',
                 'warrants', 'projects', 'phases', 'tasks', 'task_stream_entries', 'grants')
VACUUM_SCRIPT = (
    "const {Client}=require('pg');const c=new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),"
    "database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD});"
    "(async()=>{await c.connect();for(const t of JSON.parse(process.argv[1])){await c.query('VACUUM (ANALYZE) '+t);}"
    "await c.end();})().catch((e)=>{console.error(String(e.message||e));process.exit(1);});"
)


def database_env():
    url = urlparse(os.environ['RELAYHALL_TEST_DB_URL'])
    return {**os.environ, 'DB_HOST': url.hostname, 'DB_PORT': str(url.port or 5432), 'DB_NAME': unquote(url.path.lstrip('/')),
            'DB_USER': unquote(url.username or ''), 'DB_PASSWORD': unquote(url.password or '')}


FRESH_DATABASE_JS = r"""
const { Client } = require(process.argv[1]);
const [url, statements] = [new URL(process.argv[2]), JSON.parse(process.argv[3])];
url.pathname = '/postgres';
let current = 'connect';
(async () => {
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try { for (const statement of statements) { current = statement; await client.query(statement); } } finally { await client.end(); }
})().catch((error) => { console.error(`${current}: ${String(error && error.message)}`); process.exit(1); });
"""


def database_names():
    """The named database, the fresh template every run is copied from, and where the named one waits meanwhile."""
    name = unquote(urlparse(os.environ['RELAYHALL_TEST_DB_URL']).path.lstrip('/'))
    if not re.fullmatch(r'[a-z0-9_]+', name):
        raise SystemExit('the test database name must be lower-case letters, digits and underscores')
    return name, f'{name}_pcdrill_template', f'{name}_pcdrill_original'


def database_statements(statements):
    """Run maintenance statements against the server of RELAYHALL_TEST_DB_URL (never through a shell)."""
    pg = str(ROOT / 'backend/node_modules/pg')
    result = subprocess.run(['node', '-e', FRESH_DATABASE_JS, pg, os.environ['RELAYHALL_TEST_DB_URL'], json.dumps(statements)],
                            capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        raise SystemExit(f'database maintenance failed: {result.stderr.strip()[:300]}')


def migrate_fresh(database):
    """Load the base schema and run every migration into `database`, through the repository's own scripts."""
    env = {**database_env(), 'DB_NAME': database}
    for command in (['node', 'scripts/load-base-schema.js'], ['npm', 'run', '-s', 'migrate']):
        result = subprocess.run(command, cwd=ROOT / 'backend', env=env, capture_output=True, text=True, timeout=900)
        if result.returncode != 0:
            raise SystemExit(f'migrating the fresh template failed at {command[-1]}: {result.stderr.strip()[-300:]}')


def fresh_database():
    """Replace the named database with a new copy of the fresh template: no row any other drill wrote."""
    name, template, _ = database_names()
    database_statements([f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)', f'CREATE DATABASE "{name}" TEMPLATE "{template}"'])


def vacuum_seeded_tables(copy):
    done = subprocess.run(['node', '-e', VACUUM_SCRIPT, json.dumps(list(SEEDED_TABLES))], cwd=copy / 'backend',
                          env=database_env(), capture_output=True, text=True, timeout=600)
    if done.returncode != 0:
        raise SystemExit(f'VACUUM (ANALYZE) of the seeded tables failed: {done.stderr.strip()[:300]}')


def list_overheads(receipt):
    """The suite's own list-overhead figures (verifier-agent list cost minus the connector's), the same-run
    control they are bound by (the Agent's point read: one arm evaluation plus the point predicate) and the
    backstop's unit (one full scan of principals), per step."""
    if not receipt.exists():
        return None, None, None
    data = json.loads(receipt.read_text())
    lists = data.get('lists', {})
    agent, connector = lists.get('verifier-agent-parent-objects/bound'), lists.get('connector')
    point = data.get('measures', {}).get('verifier-agent-parent-objects/bound authorizedIds read')
    scans = [round(size.get('principalScan', 0), 1) for size in data.get('boardSize', [])] or None
    if not agent or not connector:
        return None, None, scans
    return [round(a['cost'] - c['cost']) for a, c in zip(agent, connector)], \
        [round(m['cost']) for m in point] if point else None, scans


def reached_jit(receipt):
    """True when the run's own receipt holds a point estimate at or over its jit_above_cost."""
    if not receipt.exists():
        return False
    data = json.loads(receipt.read_text())
    costs = [m['cost'] for series in data.get('measures', {}).values() for m in series]
    return bool(costs) and data.get('jitAboveCost', 0) > 0 and max(costs) >= data['jitAboveCost']


def run_suite(copy, out, label):
    fresh_database()
    vacuum_seeded_tables(copy)
    report = out / f'{label}.json'
    receipt = out / f'{label}-planner-cost.json'
    command = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
               '--runTestsByPath', SUITE, '--json', f'--outputFile={report}']
    env = {**os.environ, 'RELAYHALL_PLANNER_COST_RECEIPT': str(receipt)}
    timed_out = False
    with (out / f'{label}.log').open('w') as log:
        try:
            code = subprocess.run(command, cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, env=env,
                                  timeout=SUITE_RUN_TIMEOUT_SECONDS).returncode
        except subprocess.TimeoutExpired:
            code, timed_out = None, True
    overheads, once, scans = list_overheads(receipt)
    print(f"{label}: list overhead per step {overheads}, the Agent's point read (one arm evaluation plus the point "
          f"predicate) per step {once}, one full scan of principals per step {scans} (the suite bounds each overhead "
          f"by its step's point read x1.1 + 50 and by 200 scans)", flush=True)
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [a for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = ' '.join(str(f.get('message', '')) for f in result.get('testResults', []))
    return code, tests, re.sub(r'\x1b\[[0-9;]*m', '', suite_messages), timed_out


def verdict(code, tests, titles, must_fail, suite_messages, timed_out):
    """RED, MISS or INCONCLUSIVE, with the reason (see the module docstring)."""
    failing = [t for t in tests if t['status'] == 'failed']
    messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(m for t in failing for m in t.get('failureMessages', [])))
    if timed_out:
        return 'INCONCLUSIVE', f'the runner exceeded {SUITE_RUN_TIMEOUT_SECONDS} s'
    # A suite that did not compile or load has no assertion results at all, so
    # name that cause before the empty-result cases below.
    for reason, pattern in NOT_MEASURED:
        if re.search(pattern, messages + suite_messages):
            return 'INCONCLUSIVE', reason
    if not tests:
        return 'INCONCLUSIVE', 'no structured assertions: the suite wrote no JSON'
    if {t['title'] for t in tests} != titles:
        return 'INCONCLUSIVE', 'the suite did not run the tests the baseline ran'
    thrown = [t for t in failing if 'expect(' not in '\n'.join(t.get('failureMessages', []))]
    if thrown:
        return 'INCONCLUSIVE', f'{len(thrown)} test(s) failed by a thrown error, not an assertion'
    failed = {t['title'] for t in failing}
    if code != 0 and failed == must_fail:
        return 'RED', 'exactly the declared tests failed, each at an assertion'
    if not failed:
        return 'MISS', 'no test failed'
    return 'MISS', f'{len(failed & must_fail)} of {len(must_fail)} declared and {len(failed - must_fail)} undeclared tests failed'


def inconclusive(what, reason):
    print(f'INCONCLUSIVE {what}: {reason}. The suite never reached its declared assertions, so this run is '
          f'no verdict; re-run the drill.', flush=True)
    raise SystemExit(INCONCLUSIVE_EXIT)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for _, path, anchor, replacement, _, count in CONTROLS:
        exactly((ROOT / path).read_text(), anchor, replacement, count)
    suite_source = (ROOT / 'backend' / SUITE).read_text()
    for title in SUITE_TITLES:
        if suite_source.count(f"it('{title}'") != 1:
            raise SystemExit(f'a declared test title is absent from the suite source: {title!r}')
    if args.describe:
        print(json.dumps([{'control': c[0], 'file': c[1], 'mustFail': sorted(c[4])} for c in CONTROLS], indent=2))
        return

    require_disposable_database()
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='planner-cost-drill-'))
    receipts = []
    named_db, template_db, aside_db = database_names()
    # The named database is copied aside (restored at the end); the template is
    # a fresh database, migrated here, never a copy of the named one.
    database_statements([f'DROP DATABASE IF EXISTS "{template_db}" WITH (FORCE)',
                         f'DROP DATABASE IF EXISTS "{aside_db}" WITH (FORCE)',
                         f'CREATE DATABASE "{aside_db}" TEMPLATE "{named_db}"',
                         f'CREATE DATABASE "{template_db}"'])
    try:
        migrate_fresh(template_db)
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        code, tests, suite_messages, timed_out = run_suite(copy, out, 'baseline')
        titles = {t['title'] for t in tests}
        state, reason = verdict(code, tests, titles, set(), suite_messages, timed_out)
        if state == 'INCONCLUSIVE':
            inconclusive('baseline', reason)
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        if titles != SUITE_TITLES:
            raise SystemExit(f'the suite ran other tests than the declared ones: {sorted(titles ^ SUITE_TITLES)}')

        for index, (name, path, anchor, replacement, must_fail, count) in enumerate(CONTROLS, start=1):
            target = copy / path
            original = target.read_text()
            target.write_text(exactly(original, anchor, replacement, count))
            try:
                code, tests, suite_messages, timed_out = run_suite(copy, out, f'control-{index}')
            finally:
                target.write_text(original)
            failed = {t['title'] for t in tests if t['status'] == 'failed'}
            if name in OVER_JIT_ALSO and reached_jit(out / f'control-{index}-planner-cost.json'):
                must_fail = must_fail | OVER_JIT_ALSO[name]
            state, reason = verdict(code, tests, titles, must_fail, suite_messages, timed_out)
            receipts.append({'control': name, 'file': path, 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': state == 'RED', 'verdict': state, 'reason': reason})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if state == 'RED' else state} {name} -> {sorted(failed)} ({reason})", flush=True)
            if state == 'INCONCLUSIVE':
                inconclusive(f'control {index} ({name})', reason)
            if state != 'RED':
                raise SystemExit(f'control did not fail at its declared assertions: {name}')
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        database_statements([f'DROP DATABASE IF EXISTS "{named_db}" WITH (FORCE)',
                             f'CREATE DATABASE "{named_db}" TEMPLATE "{aside_db}"',
                             f'DROP DATABASE IF EXISTS "{aside_db}" WITH (FORCE)',
                             f'DROP DATABASE IF EXISTS "{template_db}" WITH (FORCE)'])
        after = fingerprints(ROOT)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == after, 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
