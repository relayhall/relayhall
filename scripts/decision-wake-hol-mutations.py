#!/usr/bin/env python3
"""Mutation drill for task 973d4fa9: decision wake must not suffer head-of-line blocking behind silent 64+ wakes.

Usage:
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<testdb> python3 scripts/decision-wake-hol-mutations.py
  python3 scripts/decision-wake-hol-mutations.py --describe
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout
ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / 'backend'
SUITE = 'src/__tests__/decisionWakeLive.test.ts'
TEST_NAME = 'head-of-line fix (973d4fa9): >64 un-acked decisions on a silent Connector never block a new decision past maxPendingPerEndpoint'

CONTROLS = [
    (
        'm1-return-early-when-room-zero',
        'backend/src/services/ConnectorWakeService.ts',
        '    if (room <= 0 && !inFlight.some((wake) => !wake.settling && wake.sends >= 1)) return;',
        '    if (room <= 0) return;',
    ),
    (
        'm2-disable-newer-preemption',
        'backend/src/services/ConnectorWakeService.ts',
        """    const olderVictim = evictable.find((wake) =>
      this.isNewerDecisionCandidate(candidateIso, candidateId, wake, scanSeq),
    );
    if (olderVictim) return olderVictim;""",
        """    const olderVictim = evictable.find((wake) =>
      this.isNewerDecisionCandidate(candidateIso, candidateId, wake, scanSeq),
    );
    if (olderVictim && now < 0) return olderVictim;""",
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
                        '-t', 'head-of-line fix',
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
