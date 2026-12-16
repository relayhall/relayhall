#!/usr/bin/env python3
"""
AM2-9 Mutation Verification Drill (E1325 Part II §B.2, Task 29bfa125).

Kills V-121 B2 (bearer receives option (b) Groups) and non-disclosable
authority leak mutants against live PostgreSQL on `accessMapV2RequirementsLive.test.ts`.
"""
import argparse
import os
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout
ROOT = Path(__file__).resolve().parent.parent
SERVICE = ROOT / "backend" / "src" / "services" / "AccessMapService.ts"

CONTROLS = [
    {
        "id": "m1-requirements-v121-bearer-group-leak",
        "file": "backend/src/services/AccessMapService.ts",
        "anchor": "    // V-121 B2: bearers NEVER get option (b).\n    if (!viewer.loginSession) {\n      return [];\n    }",
        "replacement": "    // MUTANT: leak Groups to bearers\n    if (false && !viewer.loginSession) {\n      return [];\n    }",
        "expected_test": "V-121 B2: bearers NEVER get Group options",
    },
    {
        "id": "m2-requirements-nondisclosable-leak",
        "file": "backend/src/services/AccessMapService.ts",
        "anchor": "    if (canInspectPrincipal) {\n      const targetActor = principalId === viewer.actor.principalId",
        "replacement": "    if (true || canInspectPrincipal) {\n      const targetActor = principalId === viewer.actor.principalId",
        "expected_test": "Non-disclosable principal returns alreadyHolds=null and stays byte-identical",
    },
]


def check_anchors() -> None:
    src = SERVICE.read_text(encoding="utf-8")
    for ctrl in CONTROLS:
        count = src.count(ctrl["anchor"])
        if count != 1:
            raise SystemExit(
                f"FAIL anchor {ctrl['id']} count={count} in {ctrl['file']}"
            )
        print(f"OK {ctrl['id']} -> {ctrl['file']} ({ctrl['expected_test']})")


def run_live() -> None:
    if not os.environ.get("RELAYHALL_TEST_DB_URL"):
        raise SystemExit("RELAYHALL_TEST_DB_URL is required for live mutation drill.")
    with disposable_checkout(ROOT) as work:
        svc = work / SERVICE.relative_to(ROOT)
        orig = svc.read_text(encoding="utf-8")
        try:
            for ctrl in CONTROLS:
                assert orig.count(ctrl["anchor"]) == 1
                mutated = orig.replace(ctrl["anchor"], ctrl["replacement"], 1)
                svc.write_text(mutated, encoding="utf-8")
                proc = subprocess.run(
                    ["npx", "jest", "--runInBand", "src/__tests__/accessMapV2RequirementsLive.test.ts"],
                    cwd=work / "backend",
                    capture_output=True,
                    text=True,
                )
                if proc.returncode == 0:
                    print(proc.stdout)
                    print(proc.stderr, file=sys.stderr)
                    raise SystemExit(f"SURVIVED mutant {ctrl['id']}")
                print(f"KILLED {ctrl['id']} (exit={proc.returncode})")
        finally:
            svc.write_text(orig, encoding="utf-8")
            print("Baseline restored.")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--describe", action="store_true")
    args = ap.parse_args()
    check_anchors()
    if not args.describe:
        run_live()


if __name__ == "__main__":
    main()
