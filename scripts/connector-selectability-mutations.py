#!/usr/bin/env python3
"""
Mutation drill for SD-C1 (card 048b4cca): Connector selectability schema,
backfill, 3-place approvals target census, decider standing, and switch-off parity.

Each mutant is applied inside an isolated temporary copy of the working tree
against a disposable local PG16 database and must break ONLY the named test(s).
The working tree is fingerprinted before and after so nothing is modified.

Usage (from repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \
    python3 scripts/connector-selectability-mutations.py
  python3 scripts/connector-selectability-mutations.py --describe
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
SUITES = ['src/__tests__/connectorSelectabilityMigrationLive.test.ts']

MIGRATION = 'backend/src/migrations/219_connector_selectability.sql'
SETTINGS = 'backend/src/services/ConnectorSelectabilitySettingsService.ts'
CHANGE_TARGETS = 'backend/src/utils/changeTargets.ts'
STEP_UP_GRACE = 'backend/src/utils/stepUpGrace.ts'
CHANGE_REQUEST_SERVICE = 'backend/src/services/ChangeRequestService.ts'
CONNECTOR_TARGETS = 'backend/src/services/ConnectorSelectabilityChangeTargets.ts'
CHANGE_TARGET_TABLE = 'backend/src/utils/changeTargetTable.ts'
CLI_HANDOFF = 'backend/src/utils/cliHandoffActs.ts'

SOURCES = [
    MIGRATION,
    SETTINGS,
    CHANGE_TARGETS,
    STEP_UP_GRACE,
    CHANGE_REQUEST_SERVICE,
    CONNECTOR_TARGETS,
    CHANGE_TARGET_TABLE,
    CLI_HANDOFF,
]
NOT_AN_ASSERTION = re.compile(r'Exceeded timeout|Cannot find module|SyntaxError|TypeError: .* is not a function|TS\d{4}')

T_SCHEMA = 'SD-C1 migration 219 creates selectability, task_role_namings, settings and replays 3x idempotently'
T_CHECKS = 'SD-C1 services.selectability and task_role_namings CHECK constraints enforce valid modes and kinds'
T_BACKFILL = 'SD-C1 migration 219 rewinds cleanly and backfills all legacy Connector/Gateway namings once'
T_CENSUS = 'SD-C1 3-place approvals target census and PG approvals_target_type_check match all 86 targets'
T_DECIDER = 'SD-C1 decider standing for task.connector_selection and service.selectability_share matches §3(c) on PG16'
T_SWITCH_OFF = 'SD-C1 connectorSelectabilityEnforced defaults FALSE and real routes allow cross-owner personal Connectors'

CONTROLS = [
    (
        'invert isEnforced switch check',
        SETTINGS,
        '    return settings.connectorSelectabilityEnforced === true;',
        '    return settings.connectorSelectabilityEnforced === false;',
        {T_SWITCH_OFF},
    ),
    (
        'drop tasks.execution_service_id legacy backfill from migration 219',
        MIGRATION,
        ' WHERE t.execution_service_id IS NOT NULL\n   AND s.kind IN',
        ' WHERE FALSE AND t.execution_service_id IS NOT NULL\n   AND s.kind IN',
        {T_BACKFILL},
    ),
    (
        'drop kind guard on services_selectability_kind_check in migration 219',
        MIGRATION,
        "  CHECK (kind IN ('connector', 'gateway') OR selectability = 'personal');",
        '  CHECK (TRUE);',
        {T_CHECKS},
    ),
    (
        'drop service.selectability_share from migration 219 approvals CHECK',
        MIGRATION,
        "    'task.connector_selection', 'service.selectability_share'",
        "    'task.connector_selection'",
        {T_CENSUS},
    ),
    (
        'drop task.connector_selection from stepUpGrace H_TARGETS',
        STEP_UP_GRACE,
        "  'task.connector_selection',\n  'service.selectability_share',",
        "  'service.selectability_share',",
        {T_CENSUS},
    ),
    (
        'drop non-person-owned task.connector_selection admin decider fallback',
        CHANGE_REQUEST_SERVICE,
        "      if (targetType === 'task.connector_selection' && account === null) {\n        // Non-person-owned Connector: fall through to root/administrator arm (Q2 C / E1282).",
        "      if (false && targetType === 'task.connector_selection' && account === null) {\n        // Non-person-owned Connector: fall through to root/administrator arm (Q2 C / E1282).",
        {T_DECIDER},
    ),
]


def disposable(raw: str) -> None:
    if not raw:
        raise RuntimeError('RELAYHALL_TEST_DB_URL is required')
    parsed = urlparse(raw)
    name = unquote(parsed.path.lstrip('/'))
    ci_db = os.environ.get('CI') == 'true' and parsed.hostname == 'postgres' and name == 'relayhall_ci'
    local_db = parsed.hostname in ('127.0.0.1', 'localhost', '::1') and ('test' in name.lower())
    if parsed.scheme not in ('postgres', 'postgresql') or not (ci_db or local_db):
        raise RuntimeError('Refusing a non-disposable database target')


def check_anchors(tree: Path) -> None:
    for name, rel, old, _new, _exp in CONTROLS:
        text = (tree / rel).read_text(encoding='utf-8')
        count = text.count(old)
        if count != 1:
            raise RuntimeError(f'control {name!r}: expected 1 anchor occurrence in {rel}, found {count}')


def fingerprint() -> dict:
    return {
        rel: hashlib.sha256((ROOT / rel).read_bytes()).hexdigest()
        for rel in SOURCES + ['backend/' + s for s in SUITES]
        if (ROOT / rel).is_file()
    }


def run_suites(copy: Path, out: Path, label: str, env: dict) -> dict:
    report = out / f'{label}.json'
    cmd = [
        'node', 'node_modules/jest/bin/jest.js',
        '--runInBand', '--forceExit', '--testPathIgnorePatterns=/node_modules/',
        '--runTestsByPath', *SUITES,
        f'--cacheDirectory={out / "jest-cache"}',
        '--json', f'--outputFile={report}',
    ]
    with (out / f'{label}.log').open('w', encoding='utf-8') as log:
        subprocess.run(cmd, cwd=copy / 'backend', env=env, stdout=log, stderr=subprocess.STDOUT, check=False)
    return json.loads(report.read_text(encoding='utf-8'))


def outcomes(data: dict) -> dict:
    if data.get('numRuntimeErrorTestSuites', 0) or not data.get('numTotalTests'):
        messages = ' '.join(r.get('message', '') for r in data.get('testResults', []))[:400]
        raise RuntimeError(f'a suite did not run: {messages}')
    found = {}
    for result in data.get('testResults', []):
        for case in result.get('assertionResults', []):
            if case['title'] in found:
                raise RuntimeError(f'duplicate test title {case["title"]!r}')
            found[case['title']] = (case['status'], ' '.join(case.get('failureMessages') or []))
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir')
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()
    check_anchors(ROOT)
    if args.describe:
        for name, rel, _old, _new, expected in CONTROLS:
            print(f'{name}  [{rel}]  -> {len(expected)} test(s)')
        print(f'{len(CONTROLS)} controls, every anchor found exactly once')
        return 0

    raw = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    disposable(raw)
    created_tmp = False
    if args.output_dir:
        out = Path(args.output_dir).resolve()
        out.mkdir(mode=0o700, parents=True, exist_ok=True)
    else:
        out = Path(tempfile.mkdtemp(prefix='sd-c1-mut-'))
        created_tmp = True

    before = fingerprint()
    copy = out / 'private-copy'
    if copy.exists():
        shutil.rmtree(copy)
    copy.mkdir()

    try:
        tracked = subprocess.check_output(['git', 'ls-files', '-z'], cwd=ROOT).decode().split('\0')
        for rel in filter(None, tracked):
            source = ROOT / rel
            if source.is_file():
                (copy / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, copy / rel)
        for rel in SOURCES + ['backend/' + s for s in SUITES]:
            if (ROOT / rel).is_file():
                (copy / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / rel, copy / rel)
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        check_anchors(copy)

        env = {k: v for k, v in os.environ.items() if not k.startswith(('DB_', 'PG')) and k != 'DATABASE_URL'}
        env.update(RELAYHALL_TEST_DB_URL=raw, NODE_ENV='test')

        baseline = outcomes(run_suites(copy, out, 'baseline', env))
        all_tests = set(baseline)
        red = sorted(t for t, (status, _m) in baseline.items() if status != 'passed')
        if red:
            raise RuntimeError(f'baseline is not green: {red}')

        receipts = []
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
            receipts.append({
                'control': name, 'file': rel,
                'expected': sorted(expected), 'failed': sorted(failed),
                'notAnAssertion': sorted(bad), 'exact': exact,
            })
            print(('KILLED EXACT ' if exact else 'MISMATCH ') + name, flush=True)
            if not exact:
                raise RuntimeError(f'control {name!r}: expected {sorted(expected)}, failed {sorted(failed)}, bad {sorted(bad)}')

        (out / 'receipts.json').write_text(json.dumps(receipts, indent=2), encoding='utf-8')
        after = fingerprint()
        if before != after:
            raise RuntimeError('working tree changed during mutation drill')
        print(f'ALL {len(CONTROLS)}/{len(CONTROLS)} CONTROLS KILLED EXACTLY; workspace hashes clean')
        return 0
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        if created_tmp:
            shutil.rmtree(out, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
