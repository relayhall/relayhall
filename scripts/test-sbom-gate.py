#!/usr/bin/env python3
"""Self-proof red/green controls for scripts/check-sbom.py and scripts/build-sbom.py."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CHECK_SBOM = ROOT / "scripts" / "check-sbom.py"
BUILD_SBOM = ROOT / "scripts" / "build-sbom.py"


def make_fixture(tmp: Path) -> None:
    for rel in [
        "NOTICE",
        "LICENSE",
        "dependency-policy.json",
        "docs/third-party-licenses.md",
        "docs/source-offer.md",
        "deployment/sbom/source-offer.json",
        "deployment/sbom/sbom.backend.json",
        "deployment/sbom/sbom.frontend.json",
        "deployment/sbom/sbom.cli.json",
        "backend/package.json",
        "backend/package-lock.json",
        "frontend/package.json",
        "frontend/package-lock.json",
        "cli/requirements-ci.txt",
        "cli/connector-bundle-pins.json",
        "deployment/sbom/sbom.connector-windows-x64.json",
        "scripts/build-sbom.py",
    ]:
        dst = tmp / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / rel, dst)


def run_check(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, str(CHECK_SBOM), "--root", str(root)], capture_output=True, text=True)


def main() -> int:
    real = run_check(ROOT)
    if real.returncode != 0:
        print(f"Real repository failed:\n{real.stdout}\n{real.stderr}", file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory(prefix="sbom-gate-") as td:
        base = Path(td)

        # S1: prebuilt_images_published=true with no system-package SBOM fails E1115 gate.
        s1 = base / "s1"
        s1.mkdir()
        make_fixture(s1)
        offer_path = s1 / "deployment/sbom/source-offer.json"
        offer = json.loads(offer_path.read_text(encoding="utf-8"))
        offer["prebuilt_images_published"] = True
        offer_path.write_text(json.dumps(offer, indent=2) + "\n", encoding="utf-8")
        res = run_check(s1)
        assert res.returncode != 0 and "E1115 refusal" in res.stderr, f"S1 failed: {res.stderr}"

        # S2: SBOM drift detected.
        s2 = base / "s2"
        s2.mkdir()
        make_fixture(s2)
        sbom_b = s2 / "deployment/sbom/sbom.backend.json"
        doc = json.loads(sbom_b.read_text(encoding="utf-8"))
        doc["components"].pop()
        sbom_b.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
        res = run_check(s2)
        assert res.returncode != 0 and "SBOM out of sync" in res.stderr, f"S2 failed: {res.stderr}"

        # S3: --image-os builds CycloneDX 1.6 from dpkg + apk and refuses empty inputs.
        dpkg_file = base / "dpkg.status"
        dpkg_file.write_text(
            "Package: libc6\nStatus: install ok installed\nArchitecture: amd64\nVersion: 2.36-9+deb12u9\n\n",
            encoding="utf-8",
        )
        apk_file = base / "apk.installed"
        apk_file.write_text("P:musl\nV:1.2.5-r9\nA:x86_64\nL:MIT\n\n", encoding="utf-8")
        os_out = base / "sbom.os.json"
        os_res = subprocess.run(
            [
                sys.executable,
                str(BUILD_SBOM),
                "--image-os",
                "--image-name",
                "relayhall-test",
                "--dpkg-status",
                str(dpkg_file),
                "--apk-installed",
                str(apk_file),
                "--output",
                str(os_out),
            ],
            capture_output=True,
            text=True,
        )
        assert os_res.returncode == 0, f"S3 image-os failed: {os_res.stderr}"
        os_doc = json.loads(os_out.read_text(encoding="utf-8"))
        assert os_doc["specVersion"] == "1.6" and len(os_doc["components"]) == 2

        empty_res = subprocess.run(
            [sys.executable, str(BUILD_SBOM), "--image-os", "--image-name", "relayhall-empty"],
            capture_output=True,
            text=True,
        )
        assert empty_res.returncode != 0, "S3 empty image-os should fail closed"

        # S4: prebuilt_images_published=true WITH valid system-package SBOM & source offer passes.
        s4 = base / "s4"
        s4.mkdir()
        make_fixture(s4)
        shutil.copy2(os_out, s4 / "deployment/sbom/sbom.os.json")
        offer_s4 = json.loads((s4 / "deployment/sbom/source-offer.json").read_text(encoding="utf-8"))
        offer_s4["prebuilt_images_published"] = True
        offer_s4["published_image_requirements"]["offers"] = [
            {
                "image": "relayhall-backend:1.0.0",
                "system_package_sbom": "deployment/sbom/sbom.os.json",
                "source_offer_url": "https://snapshot.debian.org/",
            }
        ]
        (s4 / "deployment/sbom/source-offer.json").write_text(json.dumps(offer_s4, indent=2) + "\n", encoding="utf-8")
        res_s4 = run_check(s4)
        assert res_s4.returncode == 0, f"S4 valid published image offer failed: {res_s4.stderr}"

    print("SBOM gate self-proof passed: S1..S4 red/green controls and real repository green.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
