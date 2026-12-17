#!/usr/bin/env python3
"""Mutation drill for CC-1 content-change channel consent record (card 430db0a2).

Each control edits ONE literal anchor in a DISPOSABLE COPY of the tree, runs
the live suite (src/__tests__/contentConsentRecordLive.test.ts) against a REAL
disposable PostgreSQL through the production Express router, services, and MCP
transport, and requires the suite to go red at EXACTLY the predeclared set of
tests by assertion (never compile failure, suite load error, or timeout).

The source tree is never edited: its bytes are fingerprinted before and after.

Usage (from repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \
    python3 scripts/content-consent-mutations.py --output-dir /tmp/cc1-mut
  python3 scripts/content-consent-mutations.py --describe   # checks every anchor, no database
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
SUITES = ['src/__tests__/contentConsentRecordLive.test.ts']
ROUTES_TASKS = 'backend/src/routes/tasks.ts'
CONSENT_SVC = 'backend/src/services/TaskContentConsentService.ts'
ELEMENT_SVC = 'backend/src/services/TaskElementService.ts'
MIGRATION_SQL = 'backend/src/migrations/220_content_consent_records.sql'
SOURCES = [ROUTES_TASKS, CONSENT_SVC, ELEMENT_SVC, MIGRATION_SQL]

T_MIGRATION = 'CC-1 migration 220 extends task_role_namings, creates task_run_content_fingerprints, and replays 3x idempotently'
T_SEALED = 'CC-1 sealed set covers all 11 fields (incl. Personality id+text hash) and EXCLUDES Subtask status'
T_WRITABLE = 'CC-1 consent records are NEVER writable by callers across Task and default-role endpoints'
T_READER = 'CC-1 reader gate & 404 concealment across REST and real MCP: owner chain & admin only, never outside readers, never on GET /tasks/:id'
T_FINGERPRINT = 'CC-1 per-run claim fingerprints record on claim without CC-3 hold, end on release/finish, and clear on delete/redaction/discard'

CONTROLS = [
    (
        'caller-writable-consent-fields',
        ROUTES_TASKS,
        '      || SERVER_WRITTEN_TASK_COLUMN_KEYS.has(field) || SERVER_WRITTEN_CONSENT_KEYS.has(field));',
        '      || SERVER_WRITTEN_TASK_COLUMN_KEYS.has(field));',
        {T_WRITABLE},
    ),
    (
        'reader-gate-allows-non-owner',
        CONSENT_SVC,
        '      if (!isAdmin && !inOwnerChain) continue;',
        '      if (false && !isAdmin && !inOwnerChain) continue;',
        {T_READER},
    ),
    (
        'shared-connector-gets-consent-record',
        CONSENT_SVC,
        "    if (!selectability || selectability === 'shared') {",
        '    if (!selectability) {',
        {T_SEALED},
    ),
    (
        'subtask-status-leaks-into-sealed-digest',
        CONSENT_SVC,
        '        `SELECT id, index, title\n           FROM subtasks',
        "        `SELECT id, index, status::text || ':' || title AS title\n           FROM subtasks",
        {T_SEALED},
    ),
    (
        'redaction-leaves-kept-text-intact',
        ELEMENT_SVC,
        '    await taskContentConsentService.clearKeptTextOnRedactionWithin(client, {',
        '    if (false) await taskContentConsentService.clearKeptTextOnRedactionWithin(client, {',
        {T_FINGERPRINT},
    ),
    (
        'discard-leaves-kept-value-intact',
        CONSENT_SVC,
        (
            '            fieldsMap.set(key, {\n'
            '              ...entry,\n'
            '              value: null,\n'
            '              keptTextCleared: true,\n'
            '              keptTextClearedAt: nowIso,\n'
            "              keptTextClearedReason: 'discard',\n"
            '            });'
        ),
        (
            '            fieldsMap.set(key, {\n'
            '              ...entry,\n'
            '              keptTextCleared: true,\n'
            '              keptTextClearedAt: nowIso,\n'
            "              keptTextClearedReason: 'discard',\n"
            '            });'
        ),
        {T_FINGERPRINT},
    ),
]

NOT_AN_ASSERTION = re.compile(
    r'TS\d{4}:|error TS|SyntaxError|Cannot find module|Exceeded timeout|timeout of \d+ms|Unable to compile'
)


def disposable(raw: str) -> None:
    if not raw:
        raise RuntimeError('RELAYHALL_TEST_DB_URL must be set')
    parsed = urlparse(raw)
    name = unquote((parsed.path or '').lstrip('/'))
    if (
        parsed.scheme not in ('postgres', 'postgresql')
        or parsed.hostname not in ('127.0.0.1', 'localhost', '::1')
        or 'test' not in name.lower()
    ):
        raise RuntimeError(f'refusing non-disposable RELAYHALL_TEST_DB_URL {raw!r}')


def check_anchors(tree: Path) -> None:
    seen = set()
    for name, rel, old, new, _expected in CONTROLS:
        if old == new:
            raise RuntimeError(f'control {name!r} is a no-op')
        if (rel, old) in seen:
            raise RuntimeError(f'duplicate anchor in {rel}: {old!r}')
        seen.add((rel, old))
        hits = (tree / rel).read_text(encoding='utf-8').count(old)
        if hits != 1:
            raise RuntimeError(f'anchor for {name!r} in {rel} matched {hits} times (expected 1)')


def fingerprint() -> dict:
    files = set(SOURCES) | {f'backend/{s}' for s in SUITES}
    return {
        rel: hashlib.sha256((ROOT / rel).read_bytes()).hexdigest()
        for rel in sorted(files)
        if (ROOT / rel).is_file()
    }


def run_suites(copy: Path, out: Path, label: str, env: dict) -> dict:
    report = out / f'{label}.json'
    cmd = [
        'npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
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
        out = Path(tempfile.mkdtemp(prefix='cc1-mut-'))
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
