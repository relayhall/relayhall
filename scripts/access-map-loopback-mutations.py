#!/usr/bin/env python3
"""AM2-5 — Loop-back (§3, why <= map) live PG16 mutation drill."""
import argparse
import hashlib
import os
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout
ROOT = Path(__file__).resolve().parents[1]

CONTROLS = [
    {
        'name': 'm1-owns-group-drop-authority-gate',
        'file': 'backend/src/services/AccessMapService.ts',
        'anchor': "if (isGroupMem && (await this.canSeeGroupAuthority(viewer, String(ownerRow.owner_id))) && (await this.loadAdmittedNode(ctx, 'group', String(ownerRow.owner_id)))) {",
        'mutant': "if (isGroupMem) {",
        'expect_failure': 'enforces why <= map across root, Group steward, non-steward member, admin bearer, Connector bearer, and Agent bearer',
    },
    {
        'name': 'm2-owns-project-group-drop-authority-gate',
        'file': 'backend/src/services/AccessMapService.ts',
        'anchor': "if (isProjMem && (await this.canSeeGroupAuthority(viewer, String(ownerRow.project_owner_id))) && (await this.loadAdmittedNode(ctx, 'group', String(ownerRow.project_owner_id)))) {",
        'mutant': "if (isProjMem) {",
        'expect_failure': 'enforces why <= map across root, Group steward, non-steward member, admin bearer, Connector bearer, and Agent bearer',
    },
]


def run_suite(work_root: Path) -> tuple[int, str]:
    env = dict(os.environ)
    proc = subprocess.run(
        ['npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/^$/', '--runTestsByPath', 'src/__tests__/accessMapV2LoopbackLive.test.ts'],
        cwd=work_root / 'backend',
        env=env,
        capture_output=True,
        text=True,
    )
    return proc.returncode, (proc.stdout or '') + (proc.stderr or '')


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for ctrl in CONTROLS:
        path = ROOT / ctrl['file']
        text = path.read_text()
        count = text.count(ctrl['anchor'])
        if count != 1:
            print(f"ERROR: {ctrl['name']} anchor matched {count} times in {ctrl['file']}", file=sys.stderr)
            return 1
        if args.describe:
            print(f"OK {ctrl['name']} -> {ctrl['file']}")

    if args.describe:
        return 0

    with disposable_checkout(ROOT) as work:
        snapshots = {ctrl['file']: (ROOT / ctrl['file']).read_bytes() for ctrl in CONTROLS}
        rc, out = run_suite(work)
        if rc != 0:
            print(out)
            print('ERROR: baseline suite failed before mutations', file=sys.stderr)
            return 1

        try:
            for ctrl in CONTROLS:
                target = work / ctrl['file']
                orig = target.read_text()
                target.write_text(orig.replace(ctrl['anchor'], ctrl['mutant'], 1))
                try:
                    m_rc, m_out = run_suite(work)
                    if m_rc == 0:
                        print(f"SURVIVED: {ctrl['name']}", file=sys.stderr)
                        return 1
                    if ctrl['expect_failure'] not in m_out:
                        print(f"WRONG FAILURE for {ctrl['name']}:\n{m_out}", file=sys.stderr)
                        return 1
                    print(f"KILLED {ctrl['name']}")
                finally:
                    target.write_bytes(snapshots[ctrl['file']])
        finally:
            for rel, data in snapshots.items():
                target = work / rel
                if hashlib.sha256(target.read_bytes()).hexdigest() != hashlib.sha256(data).hexdigest():
                    target.write_bytes(data)

        r_rc, r_out = run_suite(work)
        if r_rc != 0:
            print(r_out)
            print('ERROR: restored baseline failed', file=sys.stderr)
            return 1
        print(f"PASS: {len(CONTROLS)}/{len(CONTROLS)} controls killed cleanly and baseline restored")
        return 0


if __name__ == '__main__':
    raise SystemExit(main())
