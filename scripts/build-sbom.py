#!/usr/bin/env python3
"""Deterministic CycloneDX 1.6 SBOM generator for RelayHall Core (F5 N8, E1115).

Generates:
  - deployment/sbom/sbom.backend.json
  - deployment/sbom/sbom.frontend.json
  - deployment/sbom/sbom.cli.json

Also supports `--image-os` to build a CycloneDX 1.6 system-package SBOM from
Debian dpkg status and/or Alpine apk installed records before any prebuilt
container image publication.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import json
import re
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UUID_NS = uuid.UUID("7defaf46-fc49-4bfd-b879-4d74d5af8851")


def license_choice(expr: str) -> list[dict]:
    if " OR " in expr or " AND " in expr:
        return [{"expression": expr}]
    return [{"license": {"id": expr}}]


def integrity_to_hash(integrity: str) -> list[dict]:
    if not integrity.startswith("sha512-"):
        return []
    b64 = integrity[len("sha512-"):]
    try:
        raw = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError):
        return []
    return [{"alg": "SHA-512", "content": raw.hex()}]


def npm_purl(name: str, version: str) -> str:
    if name.startswith("@"):
        scope, pkg = name.split("/", 1)
        return f"pkg:npm/%40{scope[1:]}/{pkg}@{version}"
    return f"pkg:npm/{name}@{version}"


def build_npm_sbom(root: Path, service: str, lock_rel: str, policy: dict) -> dict:
    pkg_json = json.loads((root / service / "package.json").read_text(encoding="utf-8"))
    lock_data = json.loads((root / lock_rel).read_text(encoding="utf-8"))
    pkgs = lock_data.get("packages", {})

    elections = policy.get("disjunctive_elections", {})
    overrides = policy.get("metadata_overrides", {})
    dev_only = policy.get("dev_only_exceptions", {})

    components: list[dict] = []
    seen_refs: set[str] = set()
    for key, meta in sorted(pkgs.items()):
        if not key or not isinstance(meta, dict):
            continue
        idx = key.rfind("node_modules/")
        name = key[idx + len("node_modules/"):] if idx >= 0 else key
        version = str(meta.get("version") or "0.0.0")
        purl = npm_purl(name, version)
        bom_ref = f"{purl}#{key}" if purl in seen_refs else purl
        seen_refs.add(purl)

        raw_lic = meta.get("license")
        lic_str = raw_lic.strip() if isinstance(raw_lic, str) else ""
        props = [
            {
                "name": "relayhall:dependency-scope",
                "value": "dev" if bool(meta.get("dev", False)) else "prod",
            }
        ]
        if not lic_str and name in overrides:
            lic_str = overrides[name]["license"]
            props.append({"name": "relayhall:license-source", "value": "dependency-policy.json:metadata_overrides"})
        elif name in elections and elections[name].get("lockfile_license") == lic_str:
            lic_str = elections[name]["elected"]
            props.append({"name": "relayhall:license-source", "value": "dependency-policy.json:disjunctive_elections"})
        elif name in dev_only:
            props.append({"name": "relayhall:license-source", "value": "dependency-policy.json:dev_only_exceptions"})

        comp: dict = {
            "type": "library",
            "bom-ref": bom_ref,
            "name": name,
            "version": version,
            "purl": purl,
            "licenses": license_choice(lic_str or "NOASSERTION"),
            "properties": props,
        }
        hashes = integrity_to_hash(str(meta.get("integrity") or ""))
        if hashes:
            comp["hashes"] = hashes
        components.append(comp)

    components.sort(key=lambda c: (c["name"], c["version"], c["bom-ref"]))
    seed = f"relayhall-core:{service}:{pkg_json.get('version')}:{len(components)}"
    return {
        "$schema": "http://cyclonedx.org/schema/bom-1.6.schema.json",
        "bomFormat": "CycloneDX",
        "specVersion": "1.6",
        "serialNumber": f"urn:uuid:{uuid.uuid5(UUID_NS, seed)}",
        "version": 1,
        "metadata": {
            "component": {
                "type": "application",
                "bom-ref": f"pkg:generic/relayhall-{service}@{pkg_json.get('version')}",
                "name": f"relayhall-{service}",
                "version": str(pkg_json.get("version")),
                "licenses": [{"license": {"id": "MIT"}}],
            }
        },
        "components": components,
    }


def build_cli_sbom(root: Path, policy: dict) -> dict:
    backend_pkg = json.loads((root / "backend" / "package.json").read_text(encoding="utf-8"))
    version = str(backend_pkg.get("version"))
    req_lines = [
        ln.strip()
        for ln in (root / "cli" / "requirements-ci.txt").read_text(encoding="utf-8").splitlines()
        if ln.strip() and not ln.strip().startswith("#")
    ]
    cli_pol = policy.get("cli_python", {})
    dist_meta: dict[str, tuple[str, str]] = {}
    for mod, info in cli_pol.get("optional_runtime_imports", {}).items():
        dist_meta[info["distribution"].lower()] = ("optional-runtime", info["license"])
    for mod, info in cli_pol.get("test_only_imports", {}).items():
        dist_meta[info["distribution"].lower()] = ("test-only", info["license"])

    components: list[dict] = []
    for spec in sorted(req_lines):
        dist = re.split(r"[<>=!~;\[\s]", spec, maxsplit=1)[0].strip()
        scope, lic = dist_meta.get(dist.lower(), ("unspecified", "NOASSERTION"))
        components.append({
            "type": "library",
            "bom-ref": f"pkg:pypi/{dist.lower()}",
            "name": dist,
            "version": spec[len(dist):] or "unspecified",
            "purl": f"pkg:pypi/{dist.lower()}",
            "licenses": license_choice(lic),
            "properties": [
                {"name": "relayhall:dependency-scope", "value": scope},
                {"name": "relayhall:requirement-spec", "value": spec},
            ],
        })

    seed = f"relayhall-core:cli:{version}:{len(components)}"
    return {
        "$schema": "http://cyclonedx.org/schema/bom-1.6.schema.json",
        "bomFormat": "CycloneDX",
        "specVersion": "1.6",
        "serialNumber": f"urn:uuid:{uuid.uuid5(UUID_NS, seed)}",
        "version": 1,
        "metadata": {
            "component": {
                "type": "application",
                "bom-ref": f"pkg:generic/relayhall-cli@{version}",
                "name": "relayhall-cli",
                "version": version,
                "licenses": [{"license": {"id": "MIT"}}],
                "properties": [
                    {"name": "relayhall:runtime-dependencies", "value": "python-stdlib-only"}
                ],
            }
        },
        "components": components,
    }


def parse_dpkg_status(text: str) -> list[dict]:
    components: list[dict] = []
    for stanza in text.strip().split("\n\n"):
        if not stanza.strip():
            continue
        fields: dict[str, str] = {}
        for line in stanza.splitlines():
            if ":" in line and not line.startswith((" ", "\t")):
                k, v = line.split(":", 1)
                fields[k.strip()] = v.strip()
        if fields.get("Status") != "install ok installed":
            continue
        name = fields.get("Package", "")
        version = fields.get("Version", "")
        arch = fields.get("Architecture", "all")
        if name and version:
            purl = f"pkg:deb/debian/{name}@{version}?arch={arch}"
            components.append({
                "type": "library",
                "bom-ref": purl,
                "name": name,
                "version": version,
                "purl": purl,
                "properties": [
                    {"name": "relayhall:os-package-manager", "value": "dpkg"},
                    {"name": "relayhall:architecture", "value": arch},
                ],
            })
    return components


def parse_apk_installed(text: str) -> list[dict]:
    components: list[dict] = []
    for stanza in text.strip().split("\n\n"):
        if not stanza.strip():
            continue
        fields: dict[str, str] = {}
        for line in stanza.splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                fields[k.strip()] = v.strip()
        name = fields.get("P", "")
        version = fields.get("V", "")
        arch = fields.get("A", "noarch")
        lic = fields.get("L", "")
        if name and version:
            purl = f"pkg:apk/alpine/{name}@{version}?arch={arch}"
            comp: dict = {
                "type": "library",
                "bom-ref": purl,
                "name": name,
                "version": version,
                "purl": purl,
                "properties": [
                    {"name": "relayhall:os-package-manager", "value": "apk"},
                    {"name": "relayhall:architecture", "value": arch},
                ],
            }
            if lic:
                comp["licenses"] = [{"license": {"name": lic}}]
            components.append(comp)
    return components


def build_image_os_sbom(image_name: str, dpkg_path: Path | None, apk_path: Path | None) -> dict:
    components: list[dict] = []
    if dpkg_path is not None:
        components.extend(parse_dpkg_status(dpkg_path.read_text(encoding="utf-8")))
    if apk_path is not None:
        components.extend(parse_apk_installed(apk_path.read_text(encoding="utf-8")))
    if not components:
        raise ValueError("system-package SBOM produced 0 installed OS components")
    components.sort(key=lambda c: (c["name"], c["version"], c["bom-ref"]))
    seed = f"relayhall-image-os:{image_name}:{len(components)}"
    return {
        "$schema": "http://cyclonedx.org/schema/bom-1.6.schema.json",
        "bomFormat": "CycloneDX",
        "specVersion": "1.6",
        "serialNumber": f"urn:uuid:{uuid.uuid5(UUID_NS, seed)}",
        "version": 1,
        "metadata": {
            "component": {
                "type": "container",
                "bom-ref": f"pkg:oci/{image_name}",
                "name": image_name,
            }
        },
        "components": components,
    }


def build_connector_runtime_sbom(root: Path, platform_key: str) -> dict:
    pins_doc = json.loads((root / "cli" / "connector-bundle-pins.json").read_text(encoding="utf-8"))
    pin = (pins_doc.get("platforms") or {})[platform_key]
    backend_pkg = json.loads((root / "backend" / "package.json").read_text(encoding="utf-8"))
    version = str(backend_pkg.get("version"))
    components: list[dict] = []
    for comp in pin.get("runtimeComponents", []):
        lic = str(comp.get("license") or "NOASSERTION")
        components.append({
            "type": "library",
            "bom-ref": comp["purl"],
            "name": comp["name"],
            "version": comp["version"],
            "purl": comp["purl"],
            "licenses": license_choice(lic),
            "properties": [
                {"name": "relayhall:runtime-bundle", "value": platform_key},
                {"name": "relayhall:bundled-files", "value": ",".join(comp.get("files", []))},
            ],
        })
    components.sort(key=lambda c: (c["name"], c["version"], c["bom-ref"]))
    seed = f"relayhall-connector-runtime:{platform_key}:{pin['pythonVersion']}:{pin['sha256']}:{len(components)}"
    return {
        "$schema": "http://cyclonedx.org/schema/bom-1.6.schema.json",
        "bomFormat": "CycloneDX",
        "specVersion": "1.6",
        "serialNumber": f"urn:uuid:{uuid.uuid5(UUID_NS, seed)}",
        "version": 1,
        "metadata": {
            "component": {
                "type": "application",
                "bom-ref": f"pkg:generic/relayhall-connector-{platform_key}@{version}",
                "name": f"relayhall-connector-{platform_key}",
                "version": version,
                "licenses": [{"license": {"id": "MIT"}}],
                "properties": [
                    {"name": "relayhall:runtime-archive", "value": pin["archiveFilename"]},
                    {"name": "relayhall:runtime-archive-sha256", "value": pin["sha256"]},
                ],
            }
        },
        "components": components,
    }


def generate_all(root: Path) -> dict[str, str]:
    policy = json.loads((root / "dependency-policy.json").read_text(encoding="utf-8"))
    outputs = {
        "deployment/sbom/sbom.backend.json": json.dumps(
            build_npm_sbom(root, "backend", "backend/package-lock.json", policy), indent=2
        ) + "\n",
        "deployment/sbom/sbom.frontend.json": json.dumps(
            build_npm_sbom(root, "frontend", "frontend/package-lock.json", policy), indent=2
        ) + "\n",
        "deployment/sbom/sbom.cli.json": json.dumps(
            build_cli_sbom(root, policy), indent=2
        ) + "\n",
        "deployment/sbom/sbom.connector-windows-x64.json": json.dumps(
            build_connector_runtime_sbom(root, "windows-x64"), indent=2
        ) + "\n",
    }
    return outputs


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--image-os", action="store_true")
    parser.add_argument("--image-name", default="relayhall-image")
    parser.add_argument("--dpkg-status", type=Path)
    parser.add_argument("--apk-installed", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    if args.image_os:
        try:
            doc = build_image_os_sbom(args.image_name, args.dpkg_status, args.apk_installed)
        except (OSError, ValueError) as exc:
            print(f"Image OS SBOM failed: {exc}", file=sys.stderr)
            return 1
        rendered = json.dumps(doc, indent=2) + "\n"
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_bytes(rendered.encode("utf-8"))
        else:
            sys.stdout.write(rendered)
        return 0

    root = args.root.resolve()
    outputs = generate_all(root)
    if args.write:
        for rel, body in outputs.items():
            p = root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(body.encode("utf-8"))
        print(f"Wrote {len(outputs)} CycloneDX 1.6 SBOMs.")
        return 0

    if args.check:
        mismatches = []
        for rel, expected in outputs.items():
            p = root / rel
            if not p.is_file() or p.read_text(encoding="utf-8") != expected:
                mismatches.append(rel)
        if mismatches:
            print("SBOM drift detected:", file=sys.stderr)
            for rel in mismatches:
                print(f"- {rel} does not match build-sbom.py output", file=sys.stderr)
            return 1
        print("SBOM parity passed: all 3 CycloneDX 1.6 inventories match lockfiles and policy.")
        return 0

    parser.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
