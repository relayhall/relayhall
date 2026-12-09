#!/usr/bin/env python3
"""SD-C2b (664044f6): mutation drill for reopen clearing, closed-Task preservation, field preservation, and running-Task skip."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SUITES = ['src/__tests__/connectorSelectabilityClearingLive.test.ts']

T_CENSUS = 'SD-C2b (664044f6): Connector naming clearing, reopen rule, & schema census live PG16 suite SD-C2b census covers every Connector/profile/default column and proves clearing never auto-runs on startup or migration'
T_CLEAR = 'SD-C2b (664044f6): Connector naming clearing, reopen rule, & schema census live PG16 suite SD-C2b preflight & clearing clears open Tasks + defaults, skips running Tasks, preserves closed Tasks & person/model/effort/personality'
T_REOPEN = 'SD-C2b (664044f6): Connector naming clearing, reopen rule, & schema census live PG16 suite SD-C2b reopen rule clears old Connector namings on unarchive & completed->open across REST & MCP while preserving person roles & model/effort/personality'
T_CLI = 'SD-C2b (664044f6): Connector naming clearing, reopen rule, & schema census live PG16 suite SD-C2b operator CLI script defaults safely to --dry-run and requires confirm token for --execute'

NOT_AN_ASSERTION = re.compile(
    r'relation .* does not exist|syntax error at or near|Cannot find module|TS\\d+:|'
    r'database .* does not exist|ECONNREFUSED|connect ETIMEDOUT',
)

CONTROLS = [
    (
        'skip reopen Connector clearing in TaskManagerDB.updateTask',
        'backend/src/services/TaskManagerDB.ts',
        """      let reopenClearedWorker = false;
      if (wasTerminal && !isTerminal) {""",
        """      let reopenClearedWorker = false;
      if (wasTerminal && isTerminal) {""",
        {T_REOPEN},
    ),
    (
        'clear closed Tasks too during batch clearing',
        'backend/src/services/ConnectorSelectabilityClearingService.ts',
        """const OPEN_TASK_PREDICATE = `t.status NOT IN ('completed', 'archived') AND t.archived_at IS NULL`;""",
        """const OPEN_TASK_PREDICATE = `TRUE`;""",
        {T_CLEAR},
    ),
    (
        'wipe model/effort/personality_id when clearing task_role_profiles',
        'backend/src/services/ConnectorSelectabilityClearingService.ts',
        """              options = '{}'::jsonb,
              parameters = '{}'::jsonb,
              -- card ad038133 round 2 (B4): the Warrant goes with the Connector it was held by.
              warrant_id = NULL,
              set_by_principal_id = $3::uuid,""",
        """              options = '{}'::jsonb,
              parameters = '{}'::jsonb,
              -- card ad038133 round 2 (B4): the Warrant goes with the Connector it was held by.
              warrant_id = NULL,
              model = NULL,
              effort = NULL,
              personality_id = NULL,
              set_by_principal_id = $3::uuid,""",
        {T_CLEAR, T_REOPEN},
    ),
    (
        'fail to skip open Tasks with an active run in progress during clearing',
        'backend/src/services/ConnectorSelectabilityClearingService.ts',
        """    const clearableRes = await q.query(
      `SELECT t.id::text AS id
         FROM tasks t
        WHERE ${OPEN_TASK_PREDICATE}
          AND ${TASK_HAS_CONNECTOR_PREDICATE}
          AND NOT (${RUN_IN_PROGRESS_PREDICATE})
        ORDER BY t.id`,
    );""",
        """    const clearableRes = await q.query(
      `SELECT t.id::text AS id
         FROM tasks t
        WHERE ${OPEN_TASK_PREDICATE}
          AND ${TASK_HAS_CONNECTOR_PREDICATE}
        ORDER BY t.id`,
    );""",
        {T_CLEAR},
    ),
]


def fingerprint() -> dict[str, str]:
    files = sorted({c[1] for c in CONTROLS})
    return {f: hashlib.sha256((ROOT / f).read_bytes()).hexdigest() for f in files}


def check_anchors(tree: Path) -> None:
    for name, rel, old, _new, _exp in CONTROLS:
        text = (tree / rel).read_text(encoding='utf-8')
        n = text.count(old)
        if n != 1:
            raise RuntimeError(f'{name!r} in {rel}: expected 1 anchor, found {n}')


def run_suites(copy: Path, out: Path, label: str, env: dict[str, str]) -> dict[str, Any]:
    report = out / f'{label}.json'
    cmd = ['npx', 'jest', '--runInBand', '--no-cache', '--testPathIgnorePatterns=/node_modules/',
           '--json', f'--outputFile={report}', '--runTestsByPath', *SUITES]
    proc = subprocess.run(cmd, cwd=copy / 'backend', env=env, capture_output=True, text=True)
    if not report.exists():
        raise RuntimeError(f'{label}: jest wrote no report (exit={proc.returncode}): {proc.stdout}\n{proc.stderr}')
    return json.loads(report.read_text(encoding='utf-8'))


def outcomes(data: dict[str, Any]) -> dict[str, tuple[str, str]]:
    out: dict[str, tuple[str, str]] = {}
    for suite in data.get('testResults', []):
        results = suite.get('assertionResults', [])
        if suite.get('status') == 'failed' and not results:
            raise RuntimeError(f"suite failed before running assertions: {suite.get('message', '')}")
        for a in results:
            out[a['fullName']] = (a['status'], '\n'.join(a.get('failureMessages', [])))
    return out


def main() -> int:
    if '--describe' in sys.argv[1:]:
        check_anchors(ROOT)
        for name, rel, _o, _n, exp in CONTROLS:
            print(f'{name}  [{rel}]  -> {len(exp)} test(s)')
        print(f'{len(CONTROLS)} controls, every anchor found exactly once')
        return 0

    raw = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    if not raw:
        raise RuntimeError('RELAYHALL_TEST_DB_URL is required')

    before = fingerprint()
    out_dir = os.environ.get('MUTATION_OUT')
    created_tmp = out_dir is None
    out = Path(out_dir) if out_dir else Path(tempfile.mkdtemp(prefix='sdc2b-mut-out-'))
    out.mkdir(parents=True, exist_ok=True)
    copy = Path(tempfile.mkdtemp(prefix='sdc2b-mut-tree-'))
    try:
        for top in ('backend', 'cli', 'scripts', '.relayhall-public-allowlist'):
            src = ROOT / top
            if not src.exists():
                continue
            if src.is_file():
                dst = copy / top
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
                continue
            for p in src.rglob('*'):
                if 'node_modules' in p.parts or '__pycache__' in p.parts or p.suffix in ('.pyc',):
                    continue
                rel = p.relative_to(ROOT)
                dst = copy / rel
                if p.is_dir():
                    dst.mkdir(parents=True, exist_ok=True)
                else:
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(p, dst)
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
