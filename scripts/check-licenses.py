#!/usr/bin/env python3
"""Fail-closed dependency licence gate for RelayHall Core (F5 N8, E1115).

Audits:
  1. backend/package-lock.json and frontend/package-lock.json against
     dependency-policy.json (allowed SPDX list, explicit disjunctive elections,
     integrity-verified metadata overrides, and dev-only exemptions).
  2. cli/*.py AST imports against stdlib + cli/requirements-ci.txt +
     dependency-policy.json cli_python policy.

Refuses any GPL, AGPL, SSPL, LGPL, UNLICENSED, missing-license without pinned
override, or dev-only exception promoted to production.
"""
from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def normalize_license(raw: object) -> str:
    if isinstance(raw, str):
        return raw.strip()
    if isinstance(raw, dict) and isinstance(raw.get("type"), str):
        return raw["type"].strip()
    if isinstance(raw, list):
        parts = [normalize_license(x) for x in raw]
        parts = [p for p in parts if p]
        if len(parts) == 1:
            return parts[0]
        if parts:
            return "(" + " OR ".join(parts) + ")"
    return ""


def pkg_name_from_lock_key(key: str) -> str:
    idx = key.rfind("node_modules/")
    return key[idx + len("node_modules/"):] if idx >= 0 else key


def is_forbidden(lic: str, policy: dict) -> bool:
    upper = lic.upper()
    for exact in policy.get("forbidden_exact", []):
        if upper == exact.upper():
            return True
    tokens = re.findall(r"[A-Za-z0-9.+-]+", upper)
    for pref in policy.get("forbidden_prefixes", []):
        p = pref.upper()
        for tok in tokens:
            if tok.startswith(p):
                return True
    return False


def audit_npm_lockfile(lock_path: Path, label: str, policy: dict) -> list[str]:
    failures: list[str] = []
    if not lock_path.is_file():
        return [f"{lock_path}: missing lockfile"]
    try:
        data = json.loads(lock_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"{lock_path}: unreadable JSON: {exc}"]

    pkgs = data.get("packages")
    if not isinstance(pkgs, dict) or len(pkgs) <= 1:
        return [f"{lock_path}: empty or invalid packages map"]

    allowed = set(policy.get("allowed_licenses", []))
    elections = policy.get("disjunctive_elections", {})
    overrides = policy.get("metadata_overrides", {})
    dev_only = policy.get("dev_only_exceptions", {})

    for key, meta in sorted(pkgs.items()):
        if not key or not isinstance(meta, dict):
            continue
        name = pkg_name_from_lock_key(key)
        version = str(meta.get("version") or "")
        integrity = str(meta.get("integrity") or "")
        is_dev = bool(meta.get("dev", False))
        lic = normalize_license(meta.get("license"))

        if not lic:
            ov = overrides.get(name)
            if not ov:
                failures.append(f"{label} ({key}@{version}): missing license field and no metadata_overrides entry")
                continue
            if ov.get("version") != version:
                failures.append(f"{label} ({key}@{version}): metadata_overrides version mismatch (expected {ov.get('version')})")
                continue
            if ov.get("integrity") != integrity:
                failures.append(f"{label} ({key}@{version}): metadata_overrides integrity mismatch")
                continue
            if ov.get("license") not in allowed:
                failures.append(f"{label} ({key}@{version}): overridden license {ov.get('license')!r} not in allowed_licenses")
            continue

        if lic in allowed:
            continue

        el = elections.get(name)
        if el and el.get("version") == version and el.get("lockfile_license") == lic:
            if el.get("integrity") != integrity:
                failures.append(f"{label} ({key}@{version}): disjunctive_elections integrity mismatch")
                continue
            if el.get("elected") not in allowed:
                failures.append(f"{label} ({key}@{version}): elected license {el.get('elected')!r} not in allowed_licenses")
            continue

        dev_exc = dev_only.get(name)
        if dev_exc and dev_exc.get("version") == version and dev_exc.get("license") == lic:
            if dev_exc.get("integrity") != integrity:
                failures.append(f"{label} ({key}@{version}): dev_only_exceptions integrity mismatch")
                continue
            if not is_dev:
                failures.append(f"{label} ({key}@{version}): dev_only_exceptions package promoted to production (dev=false)")
            continue

        if is_forbidden(lic, policy):
            failures.append(f"{label} ({key}@{version}): forbidden license {lic!r}")
        else:
            failures.append(f"{label} ({key}@{version}): unreviewed/disallowed license {lic!r}")

    return failures


def parse_requirements_dists(req_path: Path) -> set[str]:
    if not req_path.is_file():
        return set()
    dists: set[str] = set()
    for line in req_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        dist = re.split(r"[<>=!~;\[\s]", line, maxsplit=1)[0].strip()
        if dist:
            dists.add(dist.lower())
    return dists


def audit_cli_python(root: Path, policy: dict) -> list[str]:
    failures: list[str] = []
    cli_dir = root / "cli"
    if not cli_dir.is_dir():
        return [f"{cli_dir}: missing cli directory"]

    req_path = cli_dir / "requirements-ci.txt"
    if not req_path.is_file():
        return [f"{req_path}: missing cli/requirements-ci.txt"]
    req_dists = parse_requirements_dists(req_path)

    cli_pol = policy.get("cli_python", {})
    allowed = set(policy.get("allowed_licenses", []))
    opt_runtime = cli_pol.get("optional_runtime_imports", {})
    test_only = cli_pol.get("test_only_imports", {})
    # tomllib entered stdlib in Python 3.11 and is guarded for 3.10 in cli/.
    stdlib = sys.stdlib_module_names | {"tomllib"}

    for mod, info in list(opt_runtime.items()) + list(test_only.items()):
        dist = str(info.get("distribution") or "").lower()
        if dist not in req_dists:
            failures.append(f"cli/requirements-ci.txt: missing declared distribution {info.get('distribution')!r}")
        if info.get("license") not in allowed:
            failures.append(f"dependency-policy.json cli_python.{mod}: license {info.get('license')!r} not allowed")

    for py_path in sorted(cli_dir.glob("*.py")):
        is_test = py_path.name.startswith("test_") or py_path.name == "connector_testkit.py"
        try:
            tree = ast.parse(py_path.read_text(encoding="utf-8"), filename=str(py_path))
        except SyntaxError as exc:
            failures.append(f"{py_path.relative_to(root)}: syntax error: {exc}")
            continue
        for node in ast.walk(tree):
            tops: list[str] = []
            if isinstance(node, ast.Import):
                tops = [alias.name.split(".")[0] for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
                tops = [node.module.split(".")[0]]
            for mod in tops:
                if mod in stdlib or mod.startswith(("relayhall", "connector_")):
                    continue
                if mod in opt_runtime:
                    continue
                if is_test and mod in test_only:
                    continue
                failures.append(f"{py_path.relative_to(root)}: unapproved third-party import {mod!r}")

    return failures


def audit_connector_runtime_pins(root: Path, policy: dict) -> list[str]:
    failures: list[str] = []
    bundle_pol = policy.get("connector_runtime_bundles") or {}
    pins_rel = bundle_pol.get("pins_file", "cli/connector-bundle-pins.json")
    pins_path = root / pins_rel
    if not pins_path.is_file():
        return [f"{pins_rel}: missing connector runtime pins file"]
    try:
        pins_doc = json.loads(pins_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"{pins_rel}: invalid JSON: {exc}"]

    allowed = set(policy.get("allowed_licenses", []))
    redist = bundle_pol.get("redistributable_exemptions", {})
    platforms = pins_doc.get("platforms") or {}
    if not platforms:
        return [f"{pins_rel}: no platforms declared"]
    for plat_key, pin in sorted(platforms.items()):
        sha = str(pin.get("sha256") or "")
        if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha.lower()):
            failures.append(f"{pins_rel} ({plat_key}): invalid or unpinned sha256 {sha!r}")
        comps = pin.get("runtimeComponents") or []
        if not comps:
            failures.append(f"{pins_rel} ({plat_key}): missing runtimeComponents inventory")
        for comp in comps:
            name = str(comp.get("name") or "")
            lic = str(comp.get("license") or "")
            if not lic:
                failures.append(f"{pins_rel} ({plat_key}:{name}): missing license")
                continue
            if lic in allowed:
                continue
            ex = redist.get(lic)
            if ex and ex.get("component") == name:
                continue
            if is_forbidden(lic, policy):
                failures.append(f"{pins_rel} ({plat_key}:{name}): forbidden license {lic!r}")
            else:
                failures.append(f"{pins_rel} ({plat_key}:{name}): unreviewed/disallowed license {lic!r}")
    return failures


def check(root: Path) -> list[str]:
    policy_path = root / "dependency-policy.json"
    if not policy_path.is_file():
        return [f"{policy_path}: missing dependency-policy.json"]
    try:
        policy = json.loads(policy_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"{policy_path}: invalid JSON: {exc}"]

    failures: list[str] = []
    failures.extend(audit_npm_lockfile(root / "backend" / "package-lock.json", "backend", policy))
    failures.extend(audit_npm_lockfile(root / "frontend" / "package-lock.json", "frontend", policy))
    failures.extend(audit_cli_python(root, policy))
    failures.extend(audit_connector_runtime_pins(root, policy))
    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    args = parser.parse_args()
    failures = check(args.root.resolve())
    if failures:
        print("Dependency licence gate failed:", file=sys.stderr)
        for item in failures:
            print(f"- {item}", file=sys.stderr)
        return 1
    print("Dependency licence gate passed: backend npm, frontend npm, and cli Python conform to dependency-policy.json.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
