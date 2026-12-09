#!/usr/bin/env python3
"""Mutation controls for TaskAnalyzer subtask append-by-name contract (5854f0d6 / 2085333 / c852032e).

Verifies both:
  1. Unit/contract mutation controls (no DB required): mutating `taskAnalyzer.createSubtask`
     to emit a synthetic non-empty `id` or weakening `TaskManagerDB.updateTask`'s
     unknown-id guard / insert path turns ONLY the 2085333 append-by-name test in
     `backend/src/__tests__/taskAnalyzerRetired.test.ts` red on its declared assertions.
  2. Optional `--live` disposable-PG16 control (`RELAYHALL_TEST_DB_URL`): executes real
     `taskAnalyzer.breakdownTask()` against PostgreSQL 16 (`TaskManagerDB`), proving baseline
     `id: ''` inserts `subtasks` rows while a synthetic non-empty `id` throws
     `Subtask id does not belong to this Task` and inserts 0 rows.

Supports `--describe` for fast-CI anchor checking (`check-drill-anchors.py`).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
TASK_ANALYZER = 'backend/src/services/taskAnalyzer.ts'
TASK_MANAGER_DB = 'backend/src/services/TaskManagerDB.ts'
TARGET_TEST = 'createSubtask emits empty string id so TaskManagerDB inserts new subtasks instead of rejecting unknown UUIDs (2085333)'

UNIT_CONTROLS: list[tuple[str, list[tuple[str, str, str]], set[str]]] = [
    (
        'task-analyzer-synthetic-nonempty-id',
        [(
            TASK_ANALYZER,
            "    return {\n"
            "      // Empty id tells TaskManagerDB.updateTask to INSERT new subtask rows and\n"
            "      // assign database SERIAL ids rather than rejecting an unknown id.\n"
            "      id: '',",
            "    return {\n"
            "      // Mutated control: synthetic id rejected by TaskManagerDB.updateTask.\n"
            "      id: `subtask-${Math.random().toString(36).slice(2)}`,",
        )],
        {TARGET_TEST},
    ),
    (
        'task-manager-drops-unknown-subtask-id-guard',
        [(
            TASK_MANAGER_DB,
            '            if (stableId) throw new Error(`Subtask id does not belong to this Task: ${stableId}`);',
            '            if (false && stableId) throw new Error(`Subtask id does not belong to this Task: ${stableId}`);',
        )],
        {TARGET_TEST},
    ),
]

LIVE_INSERT_CONTROL: tuple[str, tuple[str, str, str]] = (
    'task-manager-drops-subtask-insert-path',
    (
        TASK_MANAGER_DB,
        '            const inserted = await client.query(\n'
        '              `INSERT INTO subtasks (task_id, index, title, status, note, completed_at)\n'
        '               VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,\n'
        '              [id, i, s.text, s.status || \'empty\', s.reviewNote || null, s.completedAt || null],\n'
        '            );\n'
        '            retainedIds.add(String(inserted.rows[0].id));',
        '            void [id, i, s];',
    ),
)


def verify_anchors(root: Path) -> int:
    checked = 0
    for name, edits, _ in UNIT_CONTROLS:
        for rel, anchor, _ in edits:
            text = (root / rel).read_text(encoding='utf-8')
            count = text.count(anchor)
            if count != 1:
                raise SystemExit(f'{name}: anchor matched {count} times in {rel}: {anchor!r}')
            checked += 1
    live_name, (live_rel, live_anchor, _) = LIVE_INSERT_CONTROL
    live_count = (root / live_rel).read_text(encoding='utf-8').count(live_anchor)
    if live_count != 1:
        raise SystemExit(f'{live_name}: anchor matched {live_count} times in {live_rel}: {live_anchor!r}')
    checked += 1
    return checked


def build_unit_env() -> dict[str, str]:
    env = os.environ.copy()
    env['NODE_ENV'] = 'test'
    env['NO_COLOR'] = '1'
    env.pop('FORCE_COLOR', None)
    return env


def build_live_env(url: str) -> dict[str, str]:
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if host not in {'127.0.0.1', 'localhost', '::1', 'postgres', 'db'}:
        raise SystemExit(f'Refusing non-local database host for mutation drill: {host!r}')
    env = build_unit_env()
    env.update({
        'PGHOST': parsed.hostname or '',
        'DB_HOST': parsed.hostname or '',
        'PGPORT': str(parsed.port or 5432),
        'DB_PORT': str(parsed.port or 5432),
        'PGDATABASE': (parsed.path or '').lstrip('/'),
        'DB_NAME': (parsed.path or '').lstrip('/'),
        'PGUSER': parsed.username or '',
        'DB_USER': parsed.username or '',
        'PGPASSWORD': parsed.password or '',
        'DB_PASSWORD': parsed.password or '',
        'JWT_SECRET': env.get('JWT_SECRET') or 'task-analyzer-drill-jwt-secret-0123456789',
        'RELAYHALL_SESSIONS': 'off',
    })
    return env


def run_unit_suite(copy_root: Path, out_dir: Path, label: str, env: dict[str, str]) -> tuple[int, list[dict], str]:
    report = out_dir / f'{label}.json'
    cmd = [
        'node', 'node_modules/jest/bin/jest.js',
        '--runTestsByPath', 'src/__tests__/taskAnalyzerRetired.test.ts',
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


def run_live_roundtrip(copy_root: Path, env: dict[str, str]) -> None:
    probe = r"""
import crypto from 'crypto';
import { pool } from './src/db/connection';
import { taskAnalyzer } from './src/services/taskAnalyzer';

async function main() {
  const mode = process.argv[2];
  const taskId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  try {
    await pool.query(
      `INSERT INTO principals (id, kind, handle, display_name, status, role)
       VALUES ($1, 'human', $2, $2, 'active', 'user')`,
      [ownerId, `ta-drill-${taskId.slice(0, 8)}`],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, description, status, priority, creator_principal_id)
       VALUES ($1, 'Fix broken API component route bug', 'Investigate endpoint failure', 'todo', 'normal', $2)`,
      [taskId, ownerId],
    );
    if (mode === 'baseline') {
      const res = await taskAnalyzer.breakdownTask(taskId);
      if (!res || res.subtasks.length === 0) throw new Error('Expected non-empty baseline breakdown');
      const rows = (await pool.query('SELECT id FROM subtasks WHERE task_id = $1 ORDER BY index', [taskId])).rows;
      if (rows.length !== res.subtasks.length) {
        throw new Error(`Inserted count mismatch: db=${rows.length} returned=${res.subtasks.length}`);
      }
      for (const r of rows) {
        if (!Number.isInteger(Number(r.id)) || Number(r.id) <= 0) {
          throw new Error(`Expected SERIAL positive id, got ${String(r.id)}`);
        }
      }
      console.log(JSON.stringify({ mode, inserted: rows.length }));
      return;
    }
    if (mode === 'drop-insert') {
      const res = await taskAnalyzer.breakdownTask(taskId);
      const count = Number((await pool.query('SELECT COUNT(*)::int AS c FROM subtasks WHERE task_id = $1', [taskId])).rows[0].c);
      if (count !== 0 || (res?.subtasks.length ?? 0) !== 0) {
        throw new Error(`Expected 0 subtasks when insert path is dropped, got db=${count} returned=${res?.subtasks.length}`);
      }
      console.log(JSON.stringify({ mode, dropped: true, inserted: count }));
      return;
    }
    let rejected = false;
    try {
      await taskAnalyzer.breakdownTask(taskId);
    } catch (err: any) {
      if (String(err?.message || '').includes('Subtask id does not belong to this Task:')) {
        rejected = true;
      } else {
        throw err;
      }
    }
    if (!rejected) throw new Error('Expected TaskManagerDB to reject synthetic subtask id');
    const count = Number((await pool.query('SELECT COUNT(*)::int AS c FROM subtasks WHERE task_id = $1', [taskId])).rows[0].c);
    if (count !== 0) throw new Error(`Expected 0 subtasks on rejected synthetic id, found ${count}`);
    console.log(JSON.stringify({ mode, rejected: true, inserted: count }));
  } finally {
    await pool.query('DELETE FROM tasks WHERE id = $1', [taskId]).catch(() => {});
    await pool.query('DELETE FROM principals WHERE id = $1', [ownerId]).catch(() => {});
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
"""
    probe_file = copy_root / 'backend' / '.ta-live-probe.ts'
    try:
        probe_file.write_text(probe, encoding='utf-8')
        base = subprocess.run(
            ['node', './node_modules/ts-node/dist/bin.js', '.ta-live-probe.ts', 'baseline'],
            cwd=copy_root / 'backend', env=env, text=True, capture_output=True,
        )
        if base.returncode != 0:
            raise SystemExit(f'live baseline failed (rc={base.returncode}): {base.stdout}\n{base.stderr}')

        rel, anchor, replacement = UNIT_CONTROLS[0][1][0]
        target = copy_root / rel
        orig = target.read_text(encoding='utf-8')
        try:
            target.write_text(orig.replace(anchor, replacement, 1), encoding='utf-8')
            mut = subprocess.run(
                ['node', './node_modules/ts-node/dist/bin.js', '.ta-live-probe.ts', 'mutated'],
                cwd=copy_root / 'backend', env=env, text=True, capture_output=True,
            )
            if mut.returncode != 0:
                raise SystemExit(f'live mutated control failed (rc={mut.returncode}): {mut.stdout}\n{mut.stderr}')
            print(f'LIVE RED {UNIT_CONTROLS[0][0]} -> {mut.stdout.strip()}')
        finally:
            target.write_text(orig, encoding='utf-8')

        live_name, (live_rel, live_anchor, live_repl) = LIVE_INSERT_CONTROL
        live_target = copy_root / live_rel
        live_orig = live_target.read_text(encoding='utf-8')
        try:
            live_target.write_text(live_orig.replace(live_anchor, live_repl, 1), encoding='utf-8')
            drop_res = subprocess.run(
                ['node', './node_modules/ts-node/dist/bin.js', '.ta-live-probe.ts', 'drop-insert'],
                cwd=copy_root / 'backend', env=env, text=True, capture_output=True,
            )
            if drop_res.returncode != 0:
                raise SystemExit(f'live insert-drop control failed (rc={drop_res.returncode}): {drop_res.stdout}\n{drop_res.stderr}')
            print(f'LIVE RED {live_name} -> {drop_res.stdout.strip()}')
        finally:
            live_target.write_text(live_orig, encoding='utf-8')
    finally:
        probe_file.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--describe', action='store_true', help='Verify every mutation anchor matches uniquely without running Jest or PostgreSQL')
    parser.add_argument('--live', action='store_true', help='Also run live PG16 round-trip proof against disposable RELAYHALL_TEST_DB_URL')
    args = parser.parse_args()

    anchor_count = verify_anchors(ROOT)
    if args.describe:
        print(f'task-analyzer-subtask-append-mutations: {len(UNIT_CONTROLS)} unit + 2 live controls, {anchor_count} anchors unique')
        return 0

    with tempfile.TemporaryDirectory(prefix='rh-task-analyzer-mut-') as tmp:
        tmp_path = Path(tmp)
        copy = tmp_path / 'tree'
        out = tmp_path / 'out'
        out.mkdir(parents=True, exist_ok=True)
        shutil.copytree(ROOT, copy, ignore=shutil.ignore_patterns('node_modules', '.git', 'dist', 'build', '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        unit_env = build_unit_env()
        code, tests, msg = run_unit_suite(copy, out, 'baseline', unit_env)
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit(f'baseline failed (rc={code}): {msg[-1200:]}')

        for idx, (name, edits, must_fail) in enumerate(UNIT_CONTROLS, start=1):
            originals: dict[str, str] = {}
            try:
                for rel, anchor, replacement in edits:
                    p = copy / rel
                    orig = p.read_text(encoding='utf-8')
                    originals[rel] = orig
                    assert orig.count(anchor) == 1
                    p.write_text(orig.replace(anchor, replacement, 1), encoding='utf-8')
                code, tests, msg = run_unit_suite(copy, out, f'control-{idx}', unit_env)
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
                and not re.search(r'TS\d{4}|SyntaxError|Exceeded timeout', clean_msgs + msg)
            )
            print(f"{'RED ' if semantic else 'MISS'} {name} -> {sorted(failed)}")
            if not semantic:
                raise SystemExit(f'control did not fail cleanly at declared assertion: {name}')

        if args.live:
            url = os.environ.get('RELAYHALL_TEST_DB_URL', '')
            if not url:
                raise SystemExit('--live requires RELAYHALL_TEST_DB_URL pointing at a disposable PostgreSQL 16 DB')
            run_live_roundtrip(copy, build_live_env(url))

    print(f'all {len(UNIT_CONTROLS)} unit controls red at declared assertion; source unchanged')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
