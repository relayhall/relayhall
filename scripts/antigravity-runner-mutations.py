#!/usr/bin/env python3
"""Antigravity unattended runner mutation drill (11b11f29): kills 8 named regressions."""
import argparse
import hashlib
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout

ROOT = Path(__file__).resolve().parents[1]
AGY_MOD = ROOT / "cli" / "relayhall_connector_antigravity.py"
ADAPTERS_MOD = ROOT / "cli" / "relayhall_connector_adapters.py"
RING_MOD = ROOT / "cli" / "relayhall_connector_ring.py"
CLI_MOD = ROOT / "cli" / "relayhall_connector.py"

CONTROLS = [
    {
        "name": "M1-antigravity-binary-tamper-recheck",
        "file": AGY_MOD,
        "find": (
            '    if sha256_hex != verified.get("sha256") or size_bytes != verified.get("size"):\n'
            '        raise AntigravityTrustError("UNTRUSTED_BINARY")'
        ),
        "replace": (
            '    if False and (sha256_hex != verified.get("sha256") or size_bytes != verified.get("size")):\n'
            '        raise AntigravityTrustError("UNTRUSTED_BINARY")'
        ),
        "test": [
            "python3", "-m", "pytest", "-q", "cli/test_antigravity_collector.py",
            "-k", "test_antigravity_resolve_binary_windows_cmd_and_recheck_catches_tamper",
        ],
        "cwd": ROOT,
    },
    {
        "name": "M2-antigravity-workspace-ambient-mcp-bypass",
        "file": AGY_MOD,
        "find": "    return isinstance(servers, dict) and len(servers) == 0",
        "replace": "    return True",
        "test": [
            "python3", "-m", "pytest", "-q", "cli/test_antigravity_collector.py",
            "-k", "test_antigravity_refuses_workspace_ambient_mcp_bad_flags_and_missing_binary",
        ],
        "cwd": ROOT,
    },
    {
        "name": "M3-antigravity-agy-isolates-flag-check-bypass",
        "file": AGY_MOD,
        "find": "    return has_print and has_format and has_settings",
        "replace": "    return True",
        "test": [
            "python3", "-m", "pytest", "-q", "cli/test_antigravity_collector.py",
            "-k", "test_antigravity_refuses_workspace_ambient_mcp_bad_flags_and_missing_binary",
        ],
        "cwd": ROOT,
    },
    {
        "name": "M4-antigravity-run-env-drops-home-isolation",
        "file": AGY_MOD,
        "find": '    env["HOME"] = agy_home\n    env["USERPROFILE"] = agy_home',
        "replace": '    env.setdefault("HOME", agy_home)\n    env.setdefault("USERPROFILE", agy_home)',
        "test": [
            "python3", "-m", "pytest", "-q", "cli/test_antigravity_collector.py",
            "-k", "test_antigravity_ring_bounded_run_and_isolation_verdict",
        ],
        "cwd": ROOT,
    },
    {
        "name": "M5-antigravity-verify-shepherd-enables-skip-permissions",
        "file": AGY_MOD,
        "find": '    is_implement = kind == "implement"',
        "replace": "    is_implement = True",
        "test": [
            "python3", "-m", "pytest", "-q", "cli/test_antigravity_collector.py",
            "-k", "test_antigravity_verify_and_shepherd_roles_run_read_safe_without_skip_permissions",
        ],
        "cwd": ROOT,
    },
    {
        "name": "M6-antigravity-ring-skips-mcp-ready-handshake",
        "file": RING_MOD,
        "find": (
            '            elif self.spawn is OwnedChild and self.harness in ("codex", "claude-code", "antigravity"):\n'
            '                mcp_ready = (folder / "mcp-ready.json").is_file()'
        ),
        "replace": (
            '            elif self.spawn is OwnedChild and self.harness in ("codex", "claude-code"):\n'
            '                mcp_ready = (folder / "mcp-ready.json").is_file()'
        ),
        "test": [
            "python3", "-m", "pytest", "-q", "cli/test_antigravity_collector.py",
            "-k", "test_antigravity_owned_child_real_mcp_ready_handshake_and_unreachable_guard",
        ],
        "cwd": ROOT,
    },
    {
        "name": "M7-antigravity-doctor-skips-shepherd-scope-check",
        "file": CLI_MOD,
        "find": '        "shepherd": {"ready": len(shepherd_missing) == 0, "missingScopes": shepherd_missing},',
        "replace": '        "shepherd": {"ready": True, "missingScopes": []},',
        "test": [
            "python3", "-m", "pytest", "-q", "cli/test_antigravity_collector.py",
            "-k", "test_antigravity_doctor_reports_worker_shepherd_verifier_role_readiness_and_widening_gaps",
        ],
        "cwd": ROOT,
    },
    {
        "name": "M8-antigravity-adapter-drops-verify-shepherd-roles",
        "file": ADAPTERS_MOD,
        "find": (
            '        "supportedRoles": ["implement", "verify", "shepherd"],\n'
            '        "isolationMode": "isolated-agy-home",'
        ),
        "replace": (
            '        "supportedRoles": ["implement"],\n'
            '        "isolationMode": "isolated-agy-home",'
        ),
        "test": [
            "python3", "-m", "pytest", "-q", "cli/test_antigravity_collector.py",
            "-k", "test_antigravity_doctor_matrix_and_notify_only_backward_compatibility",
        ],
        "cwd": ROOT,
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
                res = subprocess.run(
                    c["test"],
                    cwd=work / c["cwd"].relative_to(ROOT),
                    capture_output=True,
                    text=True,
                )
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
