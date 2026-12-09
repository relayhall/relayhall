#!/usr/bin/env python3
"""Self-proof for scripts/check-doc-helptip-anchors.py."""
from __future__ import annotations

import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GATE = ROOT / 'scripts' / 'check-doc-helptip-anchors.py'


def run_gate(target_root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(GATE), '--root', str(target_root)],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )


def main() -> int:
    real = run_gate(ROOT)
    if real.returncode != 0:
        print(f'FAIL: real repository failed HelpTip doc-anchor gate:\n{real.stderr}', file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory(prefix='helptip-doc-gate-') as tmp:
        root = Path(tmp)
        src = root / 'frontend' / 'src'
        docs = root / 'docs'
        src.mkdir(parents=True)
        docs.mkdir(parents=True)
        (src / 'Test.tsx').write_text('<HelpTip docPath="/docs/sample#section-one" />\n', encoding='utf-8')

        # 1. Missing docs/sample.md must fail
        missing = run_gate(root)
        if missing.returncode == 0:
            print('FAIL: missing doc article unexpectedly passed', file=sys.stderr)
            return 1

        # 2. Article present but missing anchor must fail
        (docs / 'sample.md').write_text('# Sample\n\n## Other\n', encoding='utf-8')
        no_anchor = run_gate(root)
        if no_anchor.returncode == 0:
            print('FAIL: missing #section-one anchor unexpectedly passed', file=sys.stderr)
            return 1

        # 3. Matching heading anchor passes
        (docs / 'sample.md').write_text('# Sample\n\n## Section one\n', encoding='utf-8')
        ok = run_gate(root)
        if ok.returncode != 0:
            print(f'FAIL: valid anchor failed:\n{ok.stderr}', file=sys.stderr)
            return 1

    print('HelpTip doc-anchor gate self-proof passed (real + missing-file + missing-anchor + valid).')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
