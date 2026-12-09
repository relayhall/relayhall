#!/usr/bin/env python3
"""Self-proof red/green controls for scripts/check-licenses.py (M1-M6 + real repo)."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GATE = ROOT / "scripts" / "check-licenses.py"


def make_fixture(tmp: Path) -> None:
    shutil.copy2(ROOT / "dependency-policy.json", tmp / "dependency-policy.json")
    (tmp / "backend").mkdir()
    (tmp / "frontend").mkdir()
    (tmp / "cli").mkdir()
    shutil.copy2(ROOT / "backend" / "package-lock.json", tmp / "backend" / "package-lock.json")
    shutil.copy2(ROOT / "frontend" / "package-lock.json", tmp / "frontend" / "package-lock.json")
    shutil.copy2(ROOT / "cli" / "requirements-ci.txt", tmp / "cli" / "requirements-ci.txt")
    shutil.copy2(ROOT / "cli" / "connector-bundle-pins.json", tmp / "cli" / "connector-bundle-pins.json")
    (tmp / "cli" / "relayhall_sample.py").write_text("import json\nimport yaml\n", encoding="utf-8")
    (tmp / "cli" / "test_sample.py").write_text("import pytest\n", encoding="utf-8")


def run_gate(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(GATE), "--root", str(root)],
        capture_output=True,
        text=True,
        check=False,
    )


def mutate_lock(path: Path, fn) -> None:
    data = json.loads(path.read_text(encoding="utf-8"))
    fn(data)
    path.write_text(json.dumps(data), encoding="utf-8")


def main() -> int:
    # Real repository must pass.
    real = run_gate(ROOT)
    if real.returncode != 0:
        print(f"Real repository failed:\n{real.stdout}\n{real.stderr}", file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory(prefix="license-gate-") as td:
        base = Path(td)
        # G1: clean fixture passes.
        g1 = base / "g1"
        g1.mkdir()
        make_fixture(g1)
        res = run_gate(g1)
        assert res.returncode == 0, f"G1 expected pass: {res.stderr}"

        # M1: unreviewed prod package license.
        m1 = base / "m1"
        m1.mkdir()
        make_fixture(m1)
        mutate_lock(m1 / "backend" / "package-lock.json", lambda d: d["packages"].__setitem__(
            "node_modules/evil-custom", {"version": "1.0.0", "license": "Custom-Proprietary-1.0"}
        ))
        res = run_gate(m1)
        assert res.returncode != 0 and "evil-custom" in res.stderr, f"M1 failed to catch unreviewed license: {res.stderr}"

        # M2: GPL-3.0-only injected into lockfile.
        m2 = base / "m2"
        m2.mkdir()
        make_fixture(m2)
        mutate_lock(m2 / "frontend" / "package-lock.json", lambda d: d["packages"].__setitem__(
            "node_modules/copyleft-pkg", {"version": "2.0.0", "license": "GPL-3.0-only"}
        ))
        res = run_gate(m2)
        assert res.returncode != 0 and "forbidden license" in res.stderr, f"M2 failed to catch GPL: {res.stderr}"

        # M3: missing license without metadata_overrides.
        m3 = base / "m3"
        m3.mkdir()
        make_fixture(m3)
        mutate_lock(m3 / "backend" / "package-lock.json", lambda d: d["packages"].__setitem__(
            "node_modules/mystery-pkg", {"version": "0.1.0"}
        ))
        res = run_gate(m3)
        assert res.returncode != 0 and "missing license field" in res.stderr, f"M3 failed to catch missing license: {res.stderr}"

        # M4: dev_only_exceptions moved to production (dev=false).
        m4 = base / "m4"
        m4.mkdir()
        make_fixture(m4)
        mutate_lock(
            m4 / "frontend" / "package-lock.json",
            lambda d: d["packages"]["node_modules/axe-core"].__setitem__("dev", False),
        )
        res = run_gate(m4)
        assert res.returncode != 0 and "promoted to production" in res.stderr, f"M4 failed to catch dev_only prod promotion: {res.stderr}"

        # M5: wrong integrity hash on metadata_overrides.
        m5 = base / "m5"
        m5.mkdir()
        make_fixture(m5)
        mutate_lock(
            m5 / "backend" / "package-lock.json",
            lambda d: d["packages"]["node_modules/busboy"].__setitem__("integrity", "sha512-tampered"),
        )
        res = run_gate(m5)
        assert res.returncode != 0 and "integrity mismatch" in res.stderr, f"M5 failed to catch integrity mismatch: {res.stderr}"

        # M6: unapproved third-party import in cli/.
        m6 = base / "m6"
        m6.mkdir()
        make_fixture(m6)
        (m6 / "cli" / "relayhall_bad.py").write_text("import requests\n", encoding="utf-8")
        res = run_gate(m6)
        assert res.returncode != 0 and "requests" in res.stderr, f"M6 failed to catch CLI third-party import: {res.stderr}"

    print("License gate self-proof passed: M1..M6 red controls caught, clean fixture green, repository green.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
