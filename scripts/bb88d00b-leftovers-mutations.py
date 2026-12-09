#!/usr/bin/env python3
"""
Mutation controls for bb88d00b leftovers (V-85 [2087407] and [2087399]):

  1. KnowledgeCandidateAdmission SQL coverage/read conjunct ([2087407]):
     dropping the SQL coverage conjunct restores scan-cap starvation past 4,096
     uncovered sources.
  2. NativeReviewService.pull ([2087399]):
     reverting admitThenPage maxRows=500 -> maxRows=50 restores LIMIT 50
     starvation ahead of valid requests.
  3. POST /projects/:id/brief handover visibility ([2087399]):
     reverting filterVisibleReports back to filterAuthorizedResources drops
     promotion narrowings 2 & 3 (auto_promoted source task & assigned-only).

Usage:
  python3 scripts/bb88d00b-leftovers-mutations.py --describe
  python3 scripts/bb88d00b-leftovers-mutations.py              # unit controls (no DB)
  RELAYHALL_TEST_DB_URL=postgres://... python3 scripts/bb88d00b-leftovers-mutations.py --live
"""
import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

CONTROLS = [
    (
        'KnowledgeCandidateAdmission: drop SQL coverage conjunct before LIMIT',
        'backend/src/services/KnowledgeCandidateAdmission.ts',
        '        AND ${readSql}\n        AND (\n          ${selectorSql}',
        '        AND ${readSql}\n        AND (TRUE OR\n          ${selectorSql}',
        'src/__tests__/pageBeforeHideKnowledgeLive.test.ts',
        True,
    ),
    (
        'NativeReviewService.pull: restore pre-fix 50-row bound before current()',
        'backend/src/services/NativeReviewService.ts',
        '      limit: 50,\n      batchSize: 50,\n      maxRows: 500,',
        '      limit: 50,\n      batchSize: 50,\n      maxRows: 50,',
        'src/__tests__/nativeReviewPullWindow.test.ts',
        False,
    ),
    (
        'routes/projects.ts: drop filterVisibleReports promotion narrowings',
        'backend/src/routes/projects.ts',
        '      const visibleReports = (await filterVisibleReports(\n        req as AuthRequest,\n        structuredHandovers.reports,\n      ))',
        '      const visibleReports = (await filterAuthorizedResources(\n        req as AuthRequest,\n        \'read\',\n        structuredHandovers.reports,\n        (report) => ({ type: \'report\', id: report.id }),\n      ))',
        'src/__tests__/projectGenerateBriefAuthorization.test.ts',
        False,
    ),
]


def check_anchors() -> int:
    for name, rel_path, anchor, _, _, _ in CONTROLS:
        text = (ROOT / rel_path).read_text(encoding='utf-8')
        if anchor not in text:
            print(f'MISSING anchor for {name} in {rel_path}', file=sys.stderr)
            return 2
        print(f'OK anchor: {name}')
    return 0


def copy_repo(dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    for item in ROOT.iterdir():
        if item.name in {'.git', 'node_modules'}:
            continue
        target = dest / item.name
        if item.is_dir() and not item.is_symlink():
            shutil.copytree(
                item,
                target,
                symlinks=True,
                ignore=shutil.ignore_patterns('node_modules', '.git', 'dist'),
            )
        else:
            shutil.copy2(item, target, follow_symlinks=False)
    src_nm = ROOT / 'backend/node_modules'
    dst_nm = dest / 'backend/node_modules'
    if src_nm.exists() and not dst_nm.exists():
        dst_nm.symlink_to(src_nm)


def run_controls(include_live: bool) -> int:
    if check_anchors() != 0:
        return 2
    with tempfile.TemporaryDirectory(prefix='bb88d00b-mut-') as tmp:
        work = Path(tmp) / 'repo'
        copy_repo(work)
        for name, rel_path, anchor, replacement, suite, needs_live in CONTROLS:
            if needs_live and not include_live:
                print(f'SKIP (requires --live DB): {name}')
                continue
            target = work / rel_path
            orig = target.read_text(encoding='utf-8')
            target.write_text(orig.replace(anchor, replacement, 1), encoding='utf-8')
            try:
                res = subprocess.run(
                    ['npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/', '--runTestsByPath', suite],
                    cwd=work / 'backend',
                    capture_output=True,
                    text=True,
                )
            finally:
                target.write_text(orig, encoding='utf-8')
            combined = res.stdout + '\n' + res.stderr
            if res.returncode == 0 or 'FAIL ' not in combined:
                print(f'SURVIVED (suite did not fail a test): {name}\n{combined[-1500:]}', file=sys.stderr)
                return 1
            print(f'KILLED {name}')
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--live', action='store_true')
    args = parser.parse_args()
    if args.describe:
        return check_anchors()
    return run_controls(include_live=args.live)


if __name__ == '__main__':
    sys.exit(main())
