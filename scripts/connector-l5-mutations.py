#!/usr/bin/env python3
"""LC-L5 mutation drill (94840bad): kills 6 named safety & scope regressions."""
import argparse
import hashlib
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout

ROOT = Path(__file__).resolve().parents[1]
SETUP_MOD = ROOT / "cli" / "relayhall_connector_setup.py"
SVC_MOD = ROOT / "backend" / "src" / "services" / "ConnectorClientStateService.ts"

CONTROLS = [
    {
        "name": "M1-unattended-run-on-install",
        "file": SETUP_MOD,
        "find": '                "implement": "notify",',
        "replace": '                "implement": "run",',
        "test": ["python3", "-m", "pytest", "-q", "cli/test_connector_l5.py"],
        "cwd": ROOT,
    },
    {
        "name": "M2-skip-session-hook",
        "file": SETUP_MOD,
        "find": '    if manifest.get("harness") != "claude-code":\n        return None, None',
        "replace": '    if True:\n        return None, None',
        "test": ["python3", "-m", "pytest", "-q", "cli/test_connector_l5.py"],
        "cwd": ROOT,
    },
    {
        "name": "M3-ignore-reporting-policy-off",
        "file": SETUP_MOD,
        "find": '    if not policy_allowed:',
        "replace": '    if False and not policy_allowed:',
        "test": ["python3", "-m", "pytest", "-q", "cli/test_connector_l5.py"],
        "cwd": ROOT,
    },
    {
        "name": "M4-drop-q11-reporting-off-guidance",
        "file": SETUP_MOD,
        "find": '    if reporting_on:\n        lines.append(\n            f"Reporting is ON',
        "replace": '    if False and reporting_on:\n        lines.append(\n            f"Reporting is ON',
        "test": ["python3", "-m", "pytest", "-q", "cli/test_connector_l5.py"],
        "cwd": ROOT,
    },
    {
        "name": "M5-client-state-allows-human-caller",
        "file": SVC_MOD,
        "find": "    if (principal.kind !== 'service') {\n      throw new RequestFaultError(403, 'CONNECTOR_PRINCIPAL_REQUIRED', 'Only a connector principal may report client state');\n    }",
        "replace": "    if (false && principal.kind !== 'service') {\n      throw new RequestFaultError(403, 'CONNECTOR_PRINCIPAL_REQUIRED', 'Only a connector principal may report client state');\n    }",
        "test": ["npx", "jest", "--runInBand", "src/__tests__/connectorClientState.test.ts"],
        "cwd": ROOT / "backend",
    },
    {
        "name": "M6-client-state-drops-foreign-owner-concealment",
        "file": SVC_MOD,
        "find": "    if (!isAdmin && !isOwner && !isSelf) {\n      // Structural concealment (same pattern as /principals/me/connectors & ConnectorPairingService)\n      throw new RequestFaultError(404, 'CONNECTOR_NOT_FOUND', 'Connector not found');\n    }",
        "replace": "    if (false && !isAdmin && !isOwner && !isSelf) {\n      throw new RequestFaultError(404, 'CONNECTOR_NOT_FOUND', 'Connector not found');\n    }",
        "test": ["npx", "jest", "--runInBand", "src/__tests__/connectorClientState.test.ts"],
        "cwd": ROOT / "backend",
    },
]


def describe():
    for c in CONTROLS:
        text = c["file"].read_text(encoding="utf-8")
        count = text.count(c["find"])
        if count != 1:
            raise SystemExit(f"Anchor {c['name']}: expected 1 match in {c['file']}, found {count}")
        print(f"{c['file'].relative_to(ROOT)}: {c['name']}")
    print(f"all {len(CONTROLS)} anchors found exactly once")


def run_all():
    describe()
    with disposable_checkout(ROOT, include_cli=True) as work:
        for c in CONTROLS:
            target = work / c["file"].relative_to(ROOT)
            orig = target.read_text(encoding="utf-8")
            orig_hash = hashlib.sha256(orig.encode("utf-8")).hexdigest()
            try:
                mutated = orig.replace(c["find"], c["replace"], 1)
                target.write_text(mutated, encoding="utf-8")
                res = subprocess.run(c["test"], cwd=work / c["cwd"].relative_to(ROOT), capture_output=True, text=True)
                if res.returncode == 0:
                    print(f"SURVIVED: {c['name']}", file=sys.stderr)
                    return 1
                print(f"KILLED: {c['name']} (exit {res.returncode})")
            finally:
                target.write_text(orig, encoding="utf-8")
                restored_hash = hashlib.sha256(target.read_text(encoding="utf-8").encode("utf-8")).hexdigest()
                assert restored_hash == orig_hash, f"Hash mismatch after restore for {target}"
    print(f"{len(CONTROLS)}/{len(CONTROLS)} mutants killed; source hashes verified clean")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--describe", action="store_true")
    args = parser.parse_args()
    if args.describe:
        describe()
        return 0
    return run_all()


if __name__ == "__main__":
    raise SystemExit(main())
