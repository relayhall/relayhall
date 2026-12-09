#!/usr/bin/env python3
"""Self-proof red/green controls for scripts/check-container-images.py."""
from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GATE = ROOT / "scripts" / "check-container-images.py"


def make_fixture(tmp: Path) -> None:
    for rel in [
        "backend/Dockerfile",
        "backend/Dockerfile.dev",
        "frontend/Dockerfile",
        "frontend/Dockerfile.dev",
        "docs/example-plugin/Dockerfile",
        "docker-compose.yml",
    ]:
        dst = tmp / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / rel, dst)


def run_gate(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, str(GATE), "--root", str(root)], capture_output=True, text=True)


def main() -> int:
    real = run_gate(ROOT)
    if real.returncode != 0:
        print(f"Real repository failed:\n{real.stdout}\n{real.stderr}", file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory(prefix="container-images-gate-") as td:
        base = Path(td)

        # C1: npm install instead of npm ci in backend/Dockerfile.
        c1 = base / "c1"
        c1.mkdir()
        make_fixture(c1)
        p = c1 / "backend/Dockerfile"
        p.write_text(p.read_text(encoding="utf-8").replace("npm ci ", "npm install "), encoding="utf-8")
        res = run_gate(c1)
        assert res.returncode != 0 and "npm install instead of npm ci" in res.stderr, f"C1 failed: {res.stderr}"

        # C2: floating nginx:alpine in frontend/Dockerfile.
        c2 = base / "c2"
        c2.mkdir()
        make_fixture(c2)
        p = c2 / "frontend/Dockerfile"
        p.write_text(
            "\n".join("FROM nginx:alpine" if ln.startswith("FROM nginx:") else ln for ln in p.read_text(encoding="utf-8").splitlines()) + "\n",
            encoding="utf-8",
        )
        res = run_gate(c2)
        assert res.returncode != 0 and "must pin exact" in res.stderr, f"C2 failed: {res.stderr}"

        # C3: floating postgres:16-alpine in docker-compose.yml.
        c3 = base / "c3"
        c3.mkdir()
        make_fixture(c3)
        p = c3 / "docker-compose.yml"
        p.write_text(
            "\n".join("    image: postgres:16-alpine" if "image: postgres:" in ln else ln for ln in p.read_text(encoding="utf-8").splitlines()) + "\n",
            encoding="utf-8",
        )
        res = run_gate(c3)
        assert res.returncode != 0 and "must pin exact" in res.stderr, f"C3 failed: {res.stderr}"

        # C4: missing OCI license label on docs/example-plugin/Dockerfile.
        c4 = base / "c4"
        c4.mkdir()
        make_fixture(c4)
        p = c4 / "docs/example-plugin/Dockerfile"
        p.write_text(
            "\n".join(ln for ln in p.read_text(encoding="utf-8").splitlines() if "licenses" not in ln) + "\n",
            encoding="utf-8",
        )
        res = run_gate(c4)
        assert res.returncode != 0 and "org.opencontainers.image.licenses" in res.stderr, f"C4 failed: {res.stderr}"

        # C5: missing RELEASE_BUILT_AT in frontend/Dockerfile final stage.
        c5 = base / "c5"
        c5.mkdir()
        make_fixture(c5)
        p = c5 / "frontend/Dockerfile"
        lines = p.read_text(encoding="utf-8").splitlines()
        p.write_text("\n".join(ln for ln in lines if "org.opencontainers.image.created" not in ln) + "\n", encoding="utf-8")
        res = run_gate(c5)
        assert res.returncode != 0 and "org.opencontainers.image.created" in res.stderr, f"C5 failed: {res.stderr}"

    print("Container image packaging gate self-proof passed: C1..C5 red controls and real repository green.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
