#!/usr/bin/env python3
"""Mutation drill for ATT-B1 (3a4dbcbb): session Task write check & target_mismatch.

Usage:
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<testdb> python3 scripts/knowledge-document-upload-mutations.py
  python3 scripts/knowledge-document-upload-mutations.py --describe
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
SUITE = 'src/__tests__/knowledgeDocumentUploadLive.test.ts'

CONTROLS = [
    (
        'm1-session-task-context-read-only-allowed',
        'backend/src/services/KnowledgeWriteExecutor.ts',
        """      const writeDecision = await authorizationRepository.authorizePoint(actor, 'task', requestedTaskId, 'write');""",
        """      const writeDecision = { allowed: true as boolean };""",
    ),
    (
        'm2-task-project-target-mismatch-skipped',
        'backend/src/services/KnowledgeWriteExecutor.ts',
        """    && !(parsed.target.kind === 'project' && parsed.target.id === act.context.projectId)""",
        """    && !(parsed.target.kind === 'project' && parsed.target.id === act.context.projectId) && Boolean(0)""",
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
