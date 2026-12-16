#!/usr/bin/env python3
"""Mutation proof for LC-L3 Connector pairing (E1324 §3.2, §13, E1306, E1307)."""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout

ROOT = Path(__file__).resolve().parents[1]
SERVICE = ROOT / "backend" / "src" / "services" / "ConnectorPairingService.ts"

MUTANTS = [
    (
        "M1-single-use-race",
        SERVICE,
        [
            ("WHERE state IN ('pending', 'awaiting_approval', 'approved')\n            AND cancelled_at IS NULL",
             "WHERE cancelled_at IS NULL"),
            ("SELECT * FROM connector_pairing_reservations WHERE id = $1 FOR UPDATE",
             "SELECT * FROM connector_pairing_reservations WHERE id = $1"),
            ("|| !['pending', 'awaiting_approval', 'approved'].includes(String(row.state))",
             "|| false"),
            ("WHERE id = $1\n            AND state IN ('pending', 'awaiting_approval', 'approved')\n            AND used_at IS NULL\n        RETURNING id",
             "WHERE id = $1\n        RETURNING id"),
        ],
        "guarantees single use under concurrency",
    ),
    (
        "M2-session-liveness",
        SERVICE,
        [(
            "      if (sessionRes.rows.length !== 1) {\n        return await cancelAndRefuse('session_inactive');\n      }",
            "      if (false && sessionRes.rows.length !== 1) {\n        return await cancelAndRefuse('session_inactive');\n      }",
        )],
        "cancels reservations on sign-out, session expiry",
    ),
    (
        "M3-authority-intersection",
        SERVICE,
        [(
            "          principalId: String(connector.id),\n          scopes: effectiveScopes,",
            "          principalId: String(connector.id),\n          scopes: reservedScopes,",
        )],
        "intersects authority at exchange",
    ),
    (
        "M4-confirm-new-device-bypass",
        SERVICE,
        [(
            "      if (settings.confirmNewDevice && rowState !== 'approved') {",
            "      if (!settings.confirmNewDevice && rowState !== 'approved') {",
        )],
        "enforces Confirm each new device default ON",
    ),
    (
        "M5-uniform-refusal",
        SERVICE,
        [(
            "        // rowState === 'awaiting_approval': require the exact claimSecret issued to the first claiming device.\n        if (!presentedClaimSecret || !row.claim_secret_hash || !equalHex(sha256Hex(presentedClaimSecret), String(row.claim_secret_hash))) {\n          await client.query('ROLLBACK');\n          throw uniformPairingRefusal();\n        }",
            "        if (!presentedClaimSecret || !row.claim_secret_hash || !equalHex(sha256Hex(presentedClaimSecret), String(row.claim_secret_hash))) {\n          await client.query('ROLLBACK');\n          throw new ConnectorPairingError(409, 'PAIRING_ALREADY_CLAIMED', 'Already claimed');\n        }",
        )],
        "shows used device only to owner",
    ),
]


def run_suite(work_root: Path, test_pattern: str) -> subprocess.CompletedProcess[str]:
    cmd = [
        "npx",
        "jest",
        "--runInBand",
        "--testPathIgnorePatterns=/node_modules/",
        "--runTestsByPath",
        "src/__tests__/connectorPairingLive.test.ts",
        "-t",
        test_pattern,
    ]
    return subprocess.run(cmd, cwd=work_root / "backend", capture_output=True, text=True, check=False)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--describe", action="store_true")
    args = parser.parse_args()

    for name, path, edits, _pattern in MUTANTS:
        text = path.read_text(encoding="utf-8")
        for old, _new in edits:
            if text.count(old) != 1:
                print(f"ANCHOR ERROR in {name}: count={text.count(old)} for {old[:60]!r} in {path.relative_to(ROOT)}", file=sys.stderr)
                return 2

    if args.describe:
        for name, path, _edits, pat in MUTANTS:
            print(f"{name}: {path.relative_to(ROOT)} -> {pat}")
        print(f"all {len(MUTANTS)} anchors found exactly once")
        return 0

    if not os.environ.get("RELAYHALL_TEST_DB_URL"):
        print("RELAYHALL_TEST_DB_URL must be set to run live mutation proof", file=sys.stderr)
        return 2

    with disposable_checkout(ROOT) as work:
        baseline = run_suite(work, "")
        if baseline.returncode != 0:
            print(baseline.stdout)
            print(baseline.stderr, file=sys.stderr)
            print("Baseline live suite failed!", file=sys.stderr)
            return 1

        killed = 0
        for name, orig_path, edits, pat in MUTANTS:
            path = work / orig_path.relative_to(ROOT)
            original = path.read_text(encoding="utf-8")
            try:
                mutated = original
                for old, new in edits:
                    mutated = mutated.replace(old, new, 1)
                path.write_text(mutated, encoding="utf-8")
                res = run_suite(work, pat)
                if res.returncode == 0 or 'Tests:       0 total' in (res.stdout + res.stderr) or ' failed,' not in (res.stdout + res.stderr):
                    print(f"SURVIVED or 0 TESTS: {name} (rc={res.returncode}, expected failure on {pat!r})", file=sys.stderr)
                    print(res.stdout[-1500:], file=sys.stderr)
                    print(res.stderr[-1500:], file=sys.stderr)
                    return 1
                killed += 1
                print(f"KILLED {name} (exit={res.returncode})")
            finally:
                path.write_text(original, encoding="utf-8")

    print(f"Mutation proof passed: {killed}/{len(MUTANTS)} mutants killed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
