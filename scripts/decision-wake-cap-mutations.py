#!/usr/bin/env python3
"""Mutation drill for task a72cdc30: decision wake must bypass the 200-item oldest-first dashboard cap.

Usage:
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<testdb> python3 scripts/decision-wake-cap-mutations.py
  python3 scripts/decision-wake-cap-mutations.py --describe
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout
ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / 'backend'
SUITE = 'src/__tests__/decisionWakeLive.test.ts'
TEST_NAME = 'paired >200 pending decisions (a72cdc30): rings the newest request at 199, 200 and 201 pending decisions while dashboard owner list keeps 200 oldest-first cap'

CONTROLS = [
    (
        'm1-wake-calls-capped-list',
        'backend/src/services/ConnectorWakeService.ts',
        '    if (this.deps.actions.openOwnerDecisionIds) {',
        '    if (this.deps.actions.openOwnerDecisionIds && !this.deps.actions.listForOwner) {',
    ),
    (
        'm2-open-owner-decision-ids-caps-200',
        'backend/src/services/NotificationActionsService.ts',
        """    return items
      .filter((item) => !NOT_DECISIONS.has(String(item.kind)) && item.status === 'pending' && item.decidable !== false)
      .map((item) => String(item.id));""",
        """    return items
      .filter((item) => !NOT_DECISIONS.has(String(item.kind)) && item.status === 'pending' && item.decidable !== false)
      .reverse()
      .slice(0, ACTIONS_KIND_CAP)
      .map((item) => String(item.id));""",
    ),
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for name, rel, anchor, _ in CONTROLS:
        text = (ROOT / rel).read_text(encoding='utf-8')
        count = text.count(anchor)
        if count != 1:
            print(f'ERROR: {name}: expected 1 anchor in {rel}, got {count}', file=sys.stderr)
            return 1

    if args.describe:
        print(json.dumps({
            'suite': SUITE,
            'testName': TEST_NAME,
            'controls': [{'name': c[0], 'file': c[1]} for c in CONTROLS],
        }, indent=2))
        return 0

    if not os.environ.get('RELAYHALL_TEST_DB_URL'):
        print('ERROR: RELAYHALL_TEST_DB_URL is required', file=sys.stderr)
        return 2

    with disposable_checkout(ROOT) as work:
        work_backend = work / 'backend'
        for name, rel, anchor, replacement in CONTROLS:
            path = work / rel
            original = path.read_bytes()
            text = original.decode('utf-8')
            report = work_backend / f'.mut-{name}.json'
            try:
                path.write_bytes(text.replace(anchor, replacement, 1).encode('utf-8'))
                proc = subprocess.run(
                    [
                        'node', 'node_modules/jest/bin/jest.js', '--runInBand',
                        '--testPathIgnorePatterns=/node_modules/',
                        '--runTestsByPath', SUITE,
                        '-t', 'paired >200 pending decisions',
                        '--json', f'--outputFile={report}',
                    ],
                    cwd=work_backend,
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
                data = json.loads(report.read_text(encoding='utf-8')) if report.exists() else {}
                failed = data.get('numFailedTests', 0)
                failures = [
                    a.get('failureMessages', [])
                    for s in data.get('testResults', [])
                    for a in s.get('assertionResults', [])
                    if a.get('status') == 'failed'
                ]
                killed = proc.returncode != 0 and failed >= 1 and any(failures)
                print(json.dumps({
                    'control': name,
                    'exit': proc.returncode,
                    'failed': failed,
                    'killed': killed,
                    'sourceSha256': hashlib.sha256(original).hexdigest(),
                }))
                if not killed:
                    print(proc.stdout[-800:], proc.stderr[-800:], file=sys.stderr)
                    return 1
            finally:
                path.write_bytes(original)
                if report.exists():
                    report.unlink()
        return 0


if __name__ == '__main__':
    raise SystemExit(main())
