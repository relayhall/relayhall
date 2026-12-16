#!/usr/bin/env python3
"""Self-proof for scripts/check-drill-anchors.py (D-67, A15.2 pattern).

Proves four properties against the CLI surface:
  1. Real repo passes all --describe mutation drill scripts cleanly.
  2. A synthetic --describe script with drifted anchor (exit 1) fails closed
     and names the failing script.
  3. A synthetic tree with zero --describe scripts fails closed (never silent pass).
  4. A synthetic *-mutations.py without --describe fails closed (never silently skipped).
"""
from __future__ import annotations

import subprocess
import sys
import tempfile
from pathlib import Path

GATE = Path(__file__).resolve().parent / 'check-drill-anchors.py'
REPO_ROOT = GATE.resolve().parents[1]


def run_gate(root: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(GATE), '--root', str(root)],
        capture_output=True,
        text=True,
    )


def main() -> int:
    real = run_gate(REPO_ROOT)
    if real.returncode != 0:
        print(f'FAIL: real repository check failed:\n{real.stderr}', file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory(prefix='drill-anchors-proof-') as tmp:
        root = Path(tmp)
        scripts = root / 'scripts'
        scripts.mkdir(parents=True)

        empty = run_gate(root)
        if empty.returncode == 0:
            print('FAIL: empty scripts dir unexpectedly passed', file=sys.stderr)
            return 1

        ok_script = scripts / 'sample-ok-mutations.py'
        ok_script.write_text(
            "import sys\nif '--describe' in sys.argv:\n    print('ok')\n    sys.exit(0)\n",
            encoding='utf-8',
        )
        bad_script = scripts / 'sample-drift-mutations.py'
        bad_script.write_text(
            "import sys\nif '--describe' in sys.argv:\n    sys.stderr.write('anchor missing\\n')\n    sys.exit(1)\n",
            encoding='utf-8',
        )

        drifted = run_gate(root)
        if drifted.returncode == 0:
            print('FAIL: drifted --describe script unexpectedly passed', file=sys.stderr)
            return 1
        if 'sample-drift-mutations.py' not in drifted.stderr:
            print(f'FAIL: drifted output did not name failing script: {drifted.stderr}', file=sys.stderr)
            return 1

        bad_script.unlink()
        no_describe_script = scripts / 'sample-no-describe-mutations.py'
        no_describe_script.write_text("print('no describe support')\n", encoding='utf-8')
        missing = run_gate(root)
        if missing.returncode == 0:
            print('FAIL: *-mutations.py without --describe was silently skipped', file=sys.stderr)
            return 1
        if 'sample-no-describe-mutations.py' not in missing.stderr:
            print(f'FAIL: missing --describe output did not name failing script: {missing.stderr}', file=sys.stderr)
            return 1

        no_describe_script.unlink()
        passing = run_gate(root)
        if passing.returncode != 0:
            print(f'FAIL: passing synthetic tree failed:\n{passing.stderr}', file=sys.stderr)
            return 1

    print('Drill-anchor gate self-proof passed (real + empty + drifted + no-describe + passing).')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
