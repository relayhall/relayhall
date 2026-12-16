#!/usr/bin/env python3
"""Mutation proof for LC-L2a Client distribution & Ed25519 verification (§6.2, §6.4, §6.6, DoD #3)."""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout

ROOT = Path(__file__).resolve().parents[1]
UPDATE_MOD = ROOT / "cli" / "relayhall_connector_update.py"
LAYOUT_MOD = ROOT / "cli" / "relayhall_connector_layout.py"
CONNECTOR_MOD = ROOT / "cli" / "relayhall_connector.py"
SERVICE_MOD = ROOT / "backend" / "src" / "services" / "ConnectorClientDistributionService.ts"

MUTANTS = [
    (
        "M1-tampered-runtime-app-file",
        [
            (
                UPDATE_MOD,
                "        actual_size = target.stat().st_size\n"
                "        if actual_size != expected_size:",
                "        actual_size = target.stat().st_size\n"
                "        if False and actual_size != expected_size:",
            ),
            (
                UPDATE_MOD,
                "        actual_sha = _sha256_file(target).lower()\n"
                "        if actual_sha != expected_sha:",
                "        actual_sha = _sha256_file(target).lower()\n"
                "        if False and actual_sha != expected_sha:",
            ),
            (
                LAYOUT_MOD,
                "        actual_size = fpath.stat().st_size\n"
                "        if actual_size != int(entry.get(\"size\", -1)):",
                "        actual_size = fpath.stat().st_size\n"
                "        if False and actual_size != int(entry.get(\"size\", -1)):",
            ),
            (
                LAYOUT_MOD,
                "        actual_sha = _sha256_file(fpath)\n"
                "        if actual_sha != entry.get(\"sha256\"):",
                "        actual_sha = _sha256_file(fpath)\n"
                "        if False and actual_sha != entry.get(\"sha256\"):",
            ),
        ],
        ("pytest", "cli/test_connector_signing.py", "tampered_file_including_runtime"),
    ),
    (
        "M2-bad-manifest-signature",
        [(
            UPDATE_MOD,
            "    canonical_payload = signing_module.canonical_manifest_bytes(manifest)\n"
            "    if not signing_module.verify_ed25519(verify_key, canonical_payload, sig_env[\"signatureBytes\"]):",
            "    canonical_payload = signing_module.canonical_manifest_bytes(manifest)\n"
            "    if False and not signing_module.verify_ed25519(verify_key, canonical_payload, sig_env[\"signatureBytes\"]):",
        )],
        ("pytest", "cli/test_connector_signing.py", "confirms_trust_root_refuses_switch"),
    ),
    (
        "M3-unpinned-downgrade",
        [(
            UPDATE_MOD,
            "                if not pin_matches:\n"
            "                    raise UpdateVerificationError(\n"
            "                        \"DOWNGRADE_REFUSED\",",
            "                if False and not pin_matches:\n"
            "                    raise UpdateVerificationError(\n"
            "                        \"DOWNGRADE_REFUSED\",",
        )],
        ("pytest", "cli/test_connector_signing.py", "downgrade"),
    ),
    (
        "M4-replayed-sequence",
        [(
            UPDATE_MOD,
            "    if seq <= int(last_sequence):\n"
            "        raise UpdateVerificationError(\n"
            "            \"SERVED_SET_REPLAYED\",",
            "    if False and seq <= int(last_sequence):\n"
            "        raise UpdateVerificationError(\n"
            "            \"SERVED_SET_REPLAYED\",",
        )],
        ("pytest", "cli/test_connector_signing.py", "replayed"),
    ),
    (
        "M5-expired-statement",
        [(
            UPDATE_MOD,
            "    if now_dt >= expires_dt:\n"
            "        raise UpdateVerificationError(\n"
            "            \"SERVED_SET_EXPIRED\",",
            "    if False and now_dt >= expires_dt:\n"
            "        raise UpdateVerificationError(\n"
            "            \"SERVED_SET_EXPIRED\",",
        )],
        ("pytest", "cli/test_connector_signing.py", "expired"),
    ),
    (
        "M6-publisher-trust-refuses-board-signed-core",
        [(
            UPDATE_MOD,
            "    if trust_root == \"publisher\":\n"
            "        # §6.4: a client installed under publisher trust NEVER accepts board-signed core code.\n"
            "        if signer_kind != \"publisher\":",
            "    if trust_root == \"publisher\":\n"
            "        if False and signer_kind != \"publisher\":",
        )],
        ("pytest", "cli/test_connector_signing.py", "publisher_trust_refuses"),
    ),
    (
        "M7-conflicting-trust-root-switch",
        [
            (
                CONNECTOR_MOD,
                "    if trust_root is not None and existing_trust and trust_root != existing_trust:\n"
                "        raise ConnectorError(",
                "    if False and trust_root is not None and existing_trust and trust_root != existing_trust:\n"
                "        raise ConnectorError(",
            ),
            (
                CONNECTOR_MOD,
                "    if trust_root is not None and prev_trust and trust_root != prev_trust:\n"
                "        raise ConnectorError(",
                "    if False and trust_root is not None and prev_trust and trust_root != prev_trust:\n"
                "        raise ConnectorError(",
            ),
            (
                LAYOUT_MOD,
                "    if existing_trust and existing_trust != trust_root:\n"
                "        raise LayoutError(",
                "    if False and existing_trust and existing_trust != trust_root:\n"
                "        raise LayoutError(",
            ),
        ],
        ("pytest", "cli/test_connector_signing.py", "confirms_trust_root_refuses_switch"),
    ),
    (
        "M8-unconfigured-signing-key-503",
        [(
            SERVICE_MOD,
            "    if (!state.configured || !state.fingerprint || !state.publicKeySpkiBase64) {\n"
            "      throw new ConnectorClientDistributionError(\n"
            "        state.invalid ? 'Connector distribution signing key is invalid' : 'No connector signing key is set',\n"
            "        503,\n"
            "        'CONNECTOR_SIGNING_KEY_UNCONFIGURED',",
            "    if (!state.configured || !state.fingerprint || !state.publicKeySpkiBase64) {\n"
            "      throw new ConnectorClientDistributionError(\n"
            "        state.invalid ? 'Connector distribution signing key is invalid' : 'No connector signing key is set',\n"
            "        200,\n"
            "        'CONNECTOR_SIGNING_KEY_UNCONFIGURED',",
        )],
        ("jest", "src/__tests__/connectorClientFullAppMount.test.ts", "served-set unauthenticated"),
    ),
]


def run_check(work_root: Path, spec: tuple[str, str, str]) -> subprocess.CompletedProcess[str]:
    kind, target, filt = spec
    if kind == "pytest":
        cmd = ["python3", "-m", "pytest", "-q", target, "-k", filt]
        return subprocess.run(cmd, cwd=work_root, capture_output=True, text=True, check=False)
    cmd = ["npx", "jest", "--runInBand", "--runTestsByPath", target, "-t", filt]
    return subprocess.run(cmd, cwd=work_root / "backend", capture_output=True, text=True, check=False)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--describe", action="store_true")
    args = parser.parse_args()

    for name, edits, _spec in MUTANTS:
        for path, old, _new in edits:
            text = path.read_text(encoding="utf-8")
            if text.count(old) != 1:
                print(
                    f"ANCHOR ERROR in {name}: count={text.count(old)} for {old[:60]!r} in {path.relative_to(ROOT)}",
                    file=sys.stderr,
                )
                return 2

    if args.describe:
        for name, edits, (_k, tgt, flt) in MUTANTS:
            paths = ", ".join(sorted({str(p.relative_to(ROOT)) for p, _, _ in edits}))
            print(f"{name}: {paths} -> {tgt} ({flt})")
        print(f"all {len(MUTANTS)} anchors found exactly once")
        return 0

    with disposable_checkout(ROOT, include_cli=True) as work:
        for spec in [("pytest", "cli/test_connector_signing.py", ""), ("jest", "src/__tests__/connectorClientFullAppMount.test.ts", "")]:
            cmd = (
                ["python3", "-m", "pytest", "-q", spec[1]]
                if spec[0] == "pytest"
                else ["npx", "jest", "--runInBand", "--runTestsByPath", spec[1]]
            )
            cwd = work if spec[0] == "pytest" else work / "backend"
            base = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, check=False)
            if base.returncode != 0:
                print(base.stdout)
                print(base.stderr, file=sys.stderr)
                print(f"Baseline suite failed: {spec[1]}", file=sys.stderr)
                return 1

        killed = 0
        for name, edits, spec in MUTANTS:
            backups: dict[Path, str] = {}
            try:
                for orig_path, old, new in edits:
                    path = work / orig_path.relative_to(ROOT)
                    if path not in backups:
                        backups[path] = path.read_text(encoding="utf-8")
                    cur = path.read_text(encoding="utf-8")
                    path.write_text(cur.replace(old, new, 1), encoding="utf-8")
                res = run_check(work, spec)
                combined = res.stdout + res.stderr
                if res.returncode == 0 or ("deselected" in combined and "failed" not in combined.lower()) or "Tests:       0 total" in combined:
                    print(f"SURVIVED or 0 TESTS: {name} (rc={res.returncode})", file=sys.stderr)
                    print(res.stdout[-1200:], file=sys.stderr)
                    print(res.stderr[-1200:], file=sys.stderr)
                    return 1
                killed += 1
                print(f"KILLED {name} (exit={res.returncode})")
            finally:
                for path, orig in backups.items():
                    path.write_text(orig, encoding="utf-8")

        print(f"Mutation proof passed: {killed}/{len(MUTANTS)} mutants killed.")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
