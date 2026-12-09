#!/usr/bin/env python3
"""SBOM, NOTICE, and source-offer verification gate for RelayHall Core (F5 N8, E1115)."""
from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FORBIDDEN_TOKENS = ("GPL-", "AGPL-", "SSPL-", "LGPL-", "UNLICENSED")


def load_builder(root: Path):
    spec = importlib.util.spec_from_file_location("build_sbom", root / "scripts" / "build-sbom.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def check(root: Path) -> list[str]:
    failures: list[str] = []

    required_docs = [
        "NOTICE",
        "LICENSE",
        "docs/third-party-licenses.md",
        "docs/source-offer.md",
        "deployment/sbom/source-offer.json",
        "dependency-policy.json",
    ]
    for rel in required_docs:
        if not (root / rel).is_file():
            failures.append(f"missing required attribution/policy artifact: {rel}")
    if failures:
        return failures

    notice_txt = (root / "NOTICE").read_text(encoding="utf-8")
    if "RelayHall" not in notice_txt or "MIT License" not in notice_txt or "dompurify" not in notice_txt:
        failures.append("NOTICE: missing copyright or dompurify Apache-2.0 election notice")
    if "system-package" not in notice_txt or "source offer" not in notice_txt:
        failures.append("NOTICE: missing prebuilt-image system-package SBOM & source-offer boundary")

    try:
        offer = json.loads((root / "deployment/sbom/source-offer.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"deployment/sbom/source-offer.json: invalid JSON: {exc}"]

    if offer.get("system_package_sbom_required_before_image_publish") is not True:
        failures.append("deployment/sbom/source-offer.json: system_package_sbom_required_before_image_publish must be true")

    # E1115 gate: no prebuilt container image may be published without a full
    # system-package SBOM and written source offer.
    if offer.get("prebuilt_images_published") is True:
        offers = (offer.get("published_image_requirements") or {}).get("offers") or []
        if not offers:
            failures.append("E1115 refusal: prebuilt_images_published=true requires non-empty published_image_requirements.offers")
        for idx, entry in enumerate(offers):
            sbom_rel = entry.get("system_package_sbom")
            if not sbom_rel or not (root / sbom_rel).is_file():
                failures.append(f"E1115 refusal: published image offer[{idx}] missing system_package_sbom file {sbom_rel!r}")
                continue
            try:
                os_sbom = json.loads((root / sbom_rel).read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                failures.append(f"{sbom_rel}: invalid JSON: {exc}")
                continue
            if os_sbom.get("bomFormat") != "CycloneDX" or os_sbom.get("specVersion") != "1.6":
                failures.append(f"{sbom_rel}: must be CycloneDX 1.6")
            if not os_sbom.get("components"):
                failures.append(f"{sbom_rel}: system-package SBOM has 0 components")
            if not entry.get("source_offer_url"):
                failures.append(f"E1115 refusal: published image offer[{idx}] missing source_offer_url")

    builder = load_builder(root)
    expected = builder.generate_all(root)
    for rel, expected_body in expected.items():
        sbom_path = root / rel
        if not sbom_path.is_file():
            failures.append(f"missing SBOM file: {rel}")
            continue
        raw = sbom_path.read_text(encoding="utf-8")
        if raw != expected_body:
            failures.append(f"{rel}: SBOM out of sync with lockfile/policy (re-run scripts/build-sbom.py --write)")
            continue
        doc = json.loads(raw)
        if doc.get("bomFormat") != "CycloneDX" or doc.get("specVersion") != "1.6":
            failures.append(f"{rel}: expected CycloneDX 1.6")
        if not doc.get("components"):
            failures.append(f"{rel}: components list is empty")
        for comp in doc.get("components", []):
            for ch in comp.get("licenses", []):
                lic_val = (ch.get("license") or {}).get("id") or ch.get("expression") or ""
                upper = str(lic_val).upper()
                tokens = re.findall(r"[A-Za-z0-9.+-]+", upper)
                if any(tok.startswith(f) for f in FORBIDDEN_TOKENS for tok in tokens):
                    failures.append(f"{rel}: forbidden copyleft/unlicensed component {comp.get('name')} ({lic_val})")

    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    args = parser.parse_args()
    failures = check(args.root.resolve())
    if failures:
        print("SBOM & source-offer gate failed:", file=sys.stderr)
        for item in failures:
            print(f"- {item}", file=sys.stderr)
        return 1
    print("SBOM & source-offer gate passed: NOTICE, source-offer.json, and 4 CycloneDX 1.6 SBOMs verified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
