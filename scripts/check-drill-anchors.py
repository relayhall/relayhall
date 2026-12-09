#!/usr/bin/env python3
"""Check mutation-drill source anchors (--describe) in fast CI (D-67).

Every mutation drill under `scripts/*-mutations.py` that declares `--describe`
asserts that its literal source anchors match uniquely (count == 1) without
needing PostgreSQL or running Jest. Running them in fast CI catches anchor
drift on the commit that moves a guarded line rather than nights later in the
drill tier.

Self-proved by scripts/test-drill-anchors-gate.py. Fails closed.
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def discover_describe_scripts(scripts_dir: Path) -> list[Path]:
    found: list[Path] = []
    for path in sorted(scripts_dir.glob('*-mutations.py')):
        text = path.read_text(encoding='utf-8', errors='replace')
        if '--describe' in text:
            found.append(path)
    return found


def check_root(root: Path) -> tuple[int, list[str]]:
    scripts_dir = root / 'scripts'
    scripts = discover_describe_scripts(scripts_dir)
    if not scripts:
        return 0, [f'no --describe mutation drill scripts found under {scripts_dir}']

    failures: list[str] = []
    for script in scripts:
        try:
            res = subprocess.run(
                [sys.executable, str(script), '--describe'],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=30,
            )
        except subprocess.TimeoutExpired:
            failures.append(f'{script.name}: --describe timed out after 30s')
            continue
        if res.returncode != 0:
            detail = (res.stderr or res.stdout or '').strip().splitlines()
            tail = detail[-1] if detail else f'exit {res.returncode}'
            failures.append(f'{script.name}: rc={res.returncode}: {tail}')
    return len(scripts), failures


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
