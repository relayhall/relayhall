#!/usr/bin/env python3
"""Mutation drill for archived-Project cascade hiding & lossless restore.

Each control injects ONE literal mutation into a disposable copy of the tree,
runs `src/__tests__/archivedProjectCascadeLive.test.ts` against a real PG16
database (and checks `--describe` anchors without a database), and verifies
that weakening any hiding or execution-guard predicate causes the suite to fail.

Usage:
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<test_db> \
    python3 scripts/archived-project-cascade-mutations.py --output-dir /tmp/arch-cascade-drill
  python3 scripts/archived-project-cascade-mutations.py --describe
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
SUITE = 'src/__tests__/archivedProjectCascadeLive.test.ts'
TASKS = 'backend/src/services/TaskManagerDB.ts'
REPORTS = 'backend/src/services/ReportManager.ts'
KNOWLEDGE_ACCESS = 'backend/src/services/KnowledgeProjectAccess.ts'
KNOWLEDGE_BOARD = 'backend/src/services/KnowledgeBoardAdapter.ts'
ORCH = 'backend/src/services/TaskOrchestrationService.ts'
WAKE = 'backend/src/services/ConnectorWakeService.ts'
READINESS = 'backend/src/utils/taskReadiness.ts'

CONTROLS = [
    (
        'task-where-archived-project-dropped',
        TASKS,
        "if (filters.excludeArchivedProjects || (!filters.includeArchived && !hasExplicitProjectFilter && !queryingArchivedStatus)) {",
        "if (false && (filters.excludeArchivedProjects || (!filters.includeArchived && !hasExplicitProjectFilter && !queryingArchivedStatus))) {",
    ),
    (
        'report-list-archived-project-dropped',
        REPORTS,
        "} else if (!opts.include_archived && opts.status !== 'archived') {",
        "} else if (false && !opts.include_archived && opts.status !== 'archived') {",
    ),
    (
        'knowledge-project-access-archived-allowed',
        KNOWLEDGE_ACCESS,
        "const activeProjects = accessibleProjects.filter((project) => project.status === 'active');",
        "const activeProjects = accessibleProjects;",
    ),
    (
        'knowledge-board-reports-archived-dropped',
        KNOWLEDGE_BOARD,
        "AND (r.project_id IS NULL OR NOT EXISTS (SELECT 1 FROM projects archived_proj WHERE archived_proj.id = r.project_id AND archived_proj.status = 'archived'))",
        "AND TRUE",
    ),
    (
        'orchestration-claim-archived-guard-dropped',
        ORCH,
        "if (task.project_status === 'archived') {",
        "if (false && task.project_status === 'archived') {",
    ),
    (
        'wake-attempt-archived-guard-dropped',
        WAKE,
        "if (!row || row.project_status === 'archived'",
        "if (!row",
    ),
    (
        'readiness-archived-project-dropped',
        READINESS,
        "WHERE ready_proj.id = t.project_id AND ready_proj.status = 'archived'",
        "WHERE ready_proj.id = t.project_id AND FALSE",
    ),
]


def verify_anchors() -> None:
    for name, rel, anchor, _replacement in CONTROLS:
        text = (ROOT / rel).read_text(encoding='utf-8')
        count = text.count(anchor)
        if count != 1:
            raise AssertionError(f'{name}: expected 1 anchor match in {rel}, got {count}')


def run_jest(work_backend: Path, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ['npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/', '--runTestsByPath', SUITE],
        cwd=work_backend,
        env=env,
        capture_output=True,
        text=True,
        timeout=240,
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--output-dir', type=Path)
    args = parser.parse_args()

    verify_anchors()
    if args.describe:
        print(json.dumps({
            'suite': SUITE,
            'controls': [{'name': c[0], 'file': c[1]} for c in CONTROLS],
            'anchorsVerified': len(CONTROLS),
        }, indent=2))
        return 0

    db_url = os.environ.get('RELAYHALL_TEST_DB_URL')
    if not db_url:
        raise RuntimeError('RELAYHALL_TEST_DB_URL is required unless --describe is passed')
    parsed = urlparse(db_url)
    db_name = unquote(parsed.path.lstrip('/'))
    if not any(tok in db_name for tok in ('test', 'contract', 'fixture')) and db_name != 'relayhall_ci':
        raise RuntimeError(f'Refusing non-disposable DB: {db_name}')

    out_dir = args.output_dir or Path('/tmp/archived-project-cascade-drill')
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    copy_root = out_dir / 'repo'
    shutil.copytree(
        ROOT / 'backend',
        copy_root / 'backend',
        symlinks=True,
        ignore=shutil.ignore_patterns('dist', '.git'),
    )

    env = os.environ.copy()
    env['RELAYHALL_TEST_DB_URL'] = db_url

    baseline = run_jest(copy_root / 'backend', env)
    if baseline.returncode != 0:
        print(baseline.stdout)
        print(baseline.stderr)
        raise RuntimeError('Baseline suite failed before applying controls')

    results = []
    for name, rel, anchor, replacement in CONTROLS:
        target = copy_root / rel
        original = target.read_text(encoding='utf-8')
        assert original.count(anchor) == 1, name
        target.write_text(original.replace(anchor, replacement, 1), encoding='utf-8')
        res = run_jest(copy_root / 'backend', env)
        target.write_text(original, encoding='utf-8')
        killed = res.returncode != 0
        results.append({'control': name, 'killed': killed, 'returncode': res.returncode})
        if not killed:
            raise RuntimeError(f'Mutant {name} survived!')

    summary = {'baseline': 'pass', 'controlsKilled': len(results), 'results': results}
    (out_dir / 'summary.json').write_text(json.dumps(summary, indent=2), encoding='utf-8')
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
