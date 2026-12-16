#!/usr/bin/env python3
"""Mutation proof for K1 Verifier role-profile row lock (2087445).

Verifies that dropping the `roleProfiles?.verifier` `FOR UPDATE` branch in
`TaskManagerDB.ts` turns the behavioural K1 race test in
`verifierProfileConnectorLive.test.ts` red in a disposable copy of `backend/`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
TARGET_REL = 'backend/src/services/TaskManagerDB.ts'
SUITE = 'src/__tests__/verifierProfileConnectorLive.test.ts'
SELECTOR = r'behavioural race \(2087445\)'

CONTROLS = [
    (
        'k1-drop-assign-roles-row-lock',
        TARGET_REL,
        "        `SELECT shepherd_principal_id, verifier_principal_id, verification_none, account_owner_principal_id, owner_principal_id, project_id FROM tasks WHERE id = $1 FOR UPDATE`,",
        "        `SELECT shepherd_principal_id, verifier_principal_id, verification_none, account_owner_principal_id, owner_principal_id, project_id FROM tasks WHERE id = $1`,",
        SELECTOR,
    ),
]


def describe(target_root: Path) -> int:
    errors = []
    for name, rel, before, _after, _sel in CONTROLS:
        text = (target_root / rel).read_text(encoding='utf-8')
        cnt = text.count(before)
        if cnt != 1:
            errors.append({'control': name, 'file': rel, 'count': cnt})
    if errors:
        sys.stderr.write(json.dumps({'ok': False, 'errors': errors}) + '\n')
        return 1
    print(json.dumps({'ok': True, 'controls': len(CONTROLS)}))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--output-dir', type=Path)
    args = parser.parse_args()

    if args.describe:
        return describe(ROOT)

    assert args.output_dir is not None, '--output-dir is required'
    out = args.output_dir.resolve()
    assert ROOT != out and ROOT not in out.parents, 'Evidence must stay outside source'
    u = urlparse(os.environ.get('RELAYHALL_TEST_DB_URL', ''))
    database = unquote(u.path.lstrip('/'))
    assert u.hostname in ['127.0.0.1', 'localhost', '::1', 'postgres'] and any(
        x in database.lower() for x in ['test', 'contract', 'fixture']
    ) or (u.hostname == 'postgres' and database == 'relayhall_ci'), 'Explicit disposable DB URL required'
    out.mkdir(parents=True, exist_ok=False)

    env = os.environ.copy()
    env['NODE_ENV'] = 'test'
    env['RELAYHALL_LIVE_REQUIRED'] = '1'
    digest = lambda b: hashlib.sha256(b).hexdigest()

    with tempfile.TemporaryDirectory(prefix='rh-verifier-k1-mut-') as tmp:
        copied = Path(tmp) / 'source'
        copied.mkdir()
        shutil.copytree(
            ROOT / 'backend',
            copied / 'backend',
            ignore=shutil.ignore_patterns('node_modules', 'dist', 'coverage', '.env*', '*.log'),
        )
        (copied / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        src_sha = digest((ROOT / TARGET_REL).read_bytes())

        def invoke(label: str, selector: str | None = None):
            report = out / f'{label}.json'
            cmd = [
                'node',
                str(copied / 'backend/node_modules/jest/bin/jest.js'),
                '--runInBand',
                '--testPathIgnorePatterns=/node_modules/',
                '--runTestsByPath',
                SUITE,
                '--json',
                '--outputFile',
                str(report),
            ]
            if selector:
                cmd.extend(['--testNamePattern', selector])
            r = subprocess.run(cmd, cwd=copied / 'backend', env=env, capture_output=True, text=True, timeout=180)
            data = json.loads(report.read_text(encoding='utf-8'))
            failures = [
                a for s in data.get('testResults', []) for a in s.get('assertionResults', []) if a.get('status') == 'failed'
            ]
            return r.returncode, data, failures

        rc, data, failures = invoke('baseline', SELECTOR)
        assert rc == 0 and data['numPassedTests'] >= 1 and not failures, f'Baseline must pass: {failures}'

        name, rel, before, after, sel = CONTROLS[0]
        target = copied / rel
        original = target.read_text(encoding='utf-8')
        assert original.count(before) == 1
        target.write_text(original.replace(before, after, 1), encoding='utf-8')
        rc, data, failures = invoke(name, sel)
        assert rc != 0 and len(failures) == 1, f'Expected K1 lock-drop mutant to fail 1 behavioural race test, got rc={rc}, failures={failures}'
        assert digest((ROOT / TARGET_REL).read_bytes()) == src_sha
        print(json.dumps({'ok': True, 'control': name, 'failed': len(failures), 'baselinePassed': True}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
