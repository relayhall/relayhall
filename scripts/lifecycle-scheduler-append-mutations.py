#!/usr/bin/env python3
"""Mutation proof for the lifecycleEntrySchedulerLive append-by-name contract
(5854f0d6 / 2085333 / c852032e).

Proves against an owned completion-reference disposable PostgreSQL fixture
(`mixed_cleanup_test*`) that mutating `TaskElementService.append`'s public
`task.updated` feed emission (or changing its event name) makes ONLY
`Public append actual owner rollback/retry preserves provisional rows and effects`
in `backend/src/__tests__/lifecycleEntrySchedulerLive.test.ts` fail on its
named-event assertion (while `dependency-remove`, `finish`, and `save` remain
green). Supports `--describe` for fast-CI anchor checking (`check-drill-anchors.py`).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
ELEMENTS = 'backend/src/services/TaskElementService.ts'
TARGET_TEST = 'Public append actual owner rollback/retry preserves provisional rows and effects'

CONTROLS: list[tuple[str, list[tuple[str, str, str]], set[str]]] = [
    (
        'public-append-suppresses-feed-row',
        [(
            ELEMENTS,
            '      if (await this.streamEntryAnnounceable(client, result.entry)) {',
            '      if (false && await this.streamEntryAnnounceable(client, result.entry)) {',
        )],
        {TARGET_TEST},
    ),
    (
        'public-append-emits-wrong-event-name',
        [(
            ELEMENTS,
            "      if (await this.streamEntryAnnounceable(client, result.entry)) {\n"
            "        await feedEventService.emit(client, {\n"
            "          name: 'task.updated',\n"
            "          objectType: 'task',\n"
            "          objectId: task.id,\n"
            "          ...this.feedActor(actor),\n"
            "          projectId: task.project_id ?? null,\n"
            "          ownerPrincipalId: task.claimant_principal_id ?? null,\n"
            "          payload: { stream: { entryType: String(result.entry.event_type) } },\n"
            "        });",
            "      if (await this.streamEntryAnnounceable(client, result.entry)) {\n"
            "        await feedEventService.emit(client, {\n"
            "          name: 'task.created',\n"
            "          objectType: 'task',\n"
            "          objectId: task.id,\n"
            "          ...this.feedActor(actor),\n"
            "          projectId: task.project_id ?? null,\n"
            "          ownerPrincipalId: task.claimant_principal_id ?? null,\n"
            "          payload: { stream: { entryType: String(result.entry.event_type) } },\n"
            "        });",
        )],
        {TARGET_TEST},
    ),
]


def verify_anchors(root: Path) -> None:
    for name, edits, _ in CONTROLS:
        for rel, anchor, _ in edits:
            text = (root / rel).read_text(encoding='utf-8')
            count = text.count(anchor)
            if count != 1:
                raise SystemExit(f'{name}: anchor matched {count} times in {rel}: {anchor!r}')


def run_suite(copy_root: Path, out_dir: Path, label: str, env: dict[str, str]) -> tuple[int, list[dict], str]:
    report = out_dir / f'{label}.json'
    cmd = [
        'node', 'node_modules/jest/bin/jest.js',
        '--config', 'jest.completion-reference.config.js',
        '--runTestsByPath', 'src/__tests__/lifecycleEntrySchedulerLive.test.ts',
        '--runInBand', '--no-cache', '--forceExit',
        '--json', f'--outputFile={report}',
    ]
    res = subprocess.run(cmd, cwd=copy_root / 'backend', env=env, text=True, capture_output=True)
    tests: list[dict] = []
    if report.exists():
        data = json.loads(report.read_text(encoding='utf-8'))
        for suite in data.get('testResults', []):
            tests.extend(suite.get('assertionResults', []))
    return res.returncode, tests, (res.stdout or '') + (res.stderr or '')


def build_env() -> dict[str, str]:
    url = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    if not url or os.environ.get('RELAYHALL_OWNED_FIXTURE') != 'completion-reference':
        raise SystemExit('Requires RELAYHALL_OWNED_FIXTURE=completion-reference and RELAYHALL_TEST_DB_URL')
    u = urlparse(url)
    env = os.environ.copy()
    env.update({
        'NODE_ENV': 'test',
        'PGHOST': u.hostname or '',
        'DB_HOST': u.hostname or '',
        'PGPORT': str(u.port or ''),
        'DB_PORT': str(u.port or ''),
        'PGDATABASE': (u.path or '').lstrip('/'),
        'DB_NAME': (u.path or '').lstrip('/'),
        'PGUSER': u.username or '',
        'DB_USER': u.username or '',
        'PGPASSWORD': u.password or '',
        'DB_PASSWORD': u.password or '',
    })
    return env


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--describe', action='store_true', help='Verify every mutation anchor matches uniquely without running Jest/PG')
    args = parser.parse_args()
    verify_anchors(ROOT)
    if args.describe:
        print(f'lifecycle-scheduler-append-mutations: {len(CONTROLS)} controls, all anchors unique')
        return 0

    env = build_env()
    with tempfile.TemporaryDirectory(prefix='rh-scheduler-append-drill-') as tmp:
        tmp_path = Path(tmp)
        copy = tmp_path / 'tree'
        out = tmp_path / 'out'
        out.mkdir(parents=True, exist_ok=True)
        shutil.copytree(ROOT, copy, ignore=shutil.ignore_patterns('node_modules', '.git', 'dist', 'build', '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        code, tests, msg = run_suite(copy, out, 'baseline', env)
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit(f'baseline failed (rc={code}): {msg[-1200:]}')

        for idx, (name, edits, must_fail) in enumerate(CONTROLS, start=1):
            originals: dict[str, str] = {}
            try:
                for rel, anchor, replacement in edits:
                    p = copy / rel
                    orig = p.read_text(encoding='utf-8')
                    originals[rel] = orig
                    assert orig.count(anchor) == 1
                    p.write_text(orig.replace(anchor, replacement, 1), encoding='utf-8')
                code, tests, msg = run_suite(copy, out, f'control-{idx}', env)
            finally:
                for rel, orig in originals.items():
                    (copy / rel).write_text(orig, encoding='utf-8')

            failed = {t['title'] for t in tests if t['status'] == 'failed'}
            fail_msgs = '\n'.join(m for t in tests if t['status'] == 'failed' for m in t.get('failureMessages', []))
            clean_msgs = re.sub(r'\x1b\[[0-9;]*m', '', fail_msgs)
            semantic = (
                code != 0
                and failed == must_fail
                and 'expect(' in clean_msgs
                and not re.search(r'TS\d{4}|SyntaxError|Exceeded timeout|ECONNREFUSED', clean_msgs + msg)
            )
            print(f"{'RED ' if semantic else 'MISS'} {name} -> {sorted(failed)}")
            if not semantic:
                raise SystemExit(f'control did not fail cleanly at declared assertion: {name}')

    print(f'all {len(CONTROLS)} controls red at declared assertion; source unchanged')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
