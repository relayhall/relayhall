#!/usr/bin/env python3
"""Check mutation-drill source anchors (--describe) in fast CI (D-67, 2086742).

Every mutation drill under `scripts/*-mutations.py` (plus standalone Python
mutation drills under `scripts/` and `backend/scripts/` when present) MUST declare
`--describe` and assert that its literal source anchors match cleanly without
needing PostgreSQL or running Jest. Any `*-mutations.py` without `--describe`
fails closed instead of being silently skipped.

Self-proved by scripts/test-drill-anchors-gate.py. Fails closed.
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXTRA_SCRIPTS = ('feata-mutation-drill.py',)
BACKEND_DRILL_PATTERNS = (
    'test-lenses-b-*-controls.py',
    'authority-preview-drill.py',
    'w2-census-redproof.py',
)


def discover_drill_scripts(root: Path) -> tuple[list[Path], list[str]]:
    scripts_dir = root / 'scripts'
    found: list[Path] = []
    missing_describe: list[str] = []

    candidates: list[Path] = sorted(scripts_dir.glob('*-mutations.py'))
    for name in EXTRA_SCRIPTS:
        extra = scripts_dir / name
        if extra.is_file():
            candidates.append(extra)

    backend_scripts = root / 'backend/scripts'
    if backend_scripts.is_dir():
        for pattern in BACKEND_DRILL_PATTERNS:
            candidates.extend(sorted(backend_scripts.glob(pattern)))

    seen: set[Path] = set()
    for path in candidates:
        if path in seen:
            continue
        seen.add(path)
        text = path.read_text(encoding='utf-8', errors='replace')
        if '--describe' not in text:
            missing_describe.append(f'{path.relative_to(root)}: missing --describe mode (fail closed)')
        else:
            found.append(path)
    return found, missing_describe


def check_root(root: Path) -> tuple[int, list[str]]:
    scripts_dir = root / 'scripts'
    scripts, missing = discover_drill_scripts(root)
    if not scripts and not missing:
        return 0, [f'no --describe mutation drill scripts found under {scripts_dir}']

    failures: list[str] = list(missing)
    for script in scripts:
        rel = script.relative_to(root)
        try:
            res = subprocess.run(
                [sys.executable, str(script), '--describe'],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=30,
            )
        except subprocess.TimeoutExpired:
            failures.append(f'{rel}: --describe timed out after 30s')
            continue
        if res.returncode != 0:
            detail = (res.stderr or res.stdout or '').strip().splitlines()
            tail = detail[-1] if detail else f'exit {res.returncode}'
            failures.append(f'{rel}: rc={res.returncode}: {tail}')
    return len(scripts) + len(missing), failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        '--root',
        type=Path,
        default=ROOT,
        help='Repository root containing scripts/*-mutations.py (default: repo root)',
    )
    args = parser.parse_args()
    count, failures = check_root(args.root.resolve())
    if failures:
        for msg in failures:
            print(f'FAIL: {msg}', file=sys.stderr)
        print(
            f'Drill-anchor gate failed ({len(failures)} error(s) across {count} script(s)).',
            file=sys.stderr,
        )
        return 1
    print(f'Drill-anchor gate passed ({count} --describe mutation script(s)).')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
