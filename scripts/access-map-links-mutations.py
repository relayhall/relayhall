#!/usr/bin/env python3
"""
Mutation controls for AM2-4 (`06ed1c46` — Open to everybody, and links).

Usage:
  python3 scripts/access-map-links-mutations.py --describe
  RELAYHALL_TEST_DB_URL=postgres://... python3 scripts/access-map-links-mutations.py
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout
ROOT = Path(__file__).resolve().parent.parent

CONTROLS = [
    {
        'name': 'm1-person-card-other-groups',
        'file': 'backend/src/services/AccessMapService.ts',
        'anchor': """           JOIN group_members gm_viewer
             ON gm_viewer.group_id = g.id AND gm_viewer.account_principal_id = $1::uuid
           JOIN group_members gm_target""",
        'mutant': "           JOIN group_members gm_target",
        'expect_failure': 'E1266 person-card exposes ONLY name, kind, shared Groups, and mapPath',
    },
    {
        'name': 'm2-person-card-skip-hidden-check',
        'file': 'backend/src/services/AccessMapService.ts',
        'anchor': """    const seedNode = await this.loadAdmittedNode(ctx, seed.kind, seed.rawId);
    if (!seedNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }
    if (overBudget()) throw accessMapTimeout();

    let sharedGroups: Array<{ id: string; name: string }> = [];""",
        'mutant': """    const seedNode = await this.loadAdmittedNode(ctx, seed.kind, seed.rawId) ?? {
      id: seed.nodeId, kind: seed.kind, label: seed.rawId, status: 'active', attrs: {},
    };
    if (overBudget()) throw accessMapTimeout();

    let sharedGroups: Array<{ id: string; name: string }> = [];""",
        'expect_failure': 'person-card conceals hidden, suspended, unconnected, and missing principals identically (404)',
    },
    {
        'name': 'm3-principals-groups-drop-manage-gate',
        'file': 'backend/src/routes/principals.ts',
        'anchor': """router.get('/:id/groups', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) {
    sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'principal id must be a full UUID');
    return;
  }
  const isOwn = req.principal?.id != null && req.principal.id === req.params.id;
  if (!isOwn && !requireManageAuthority(req, res)) return;""",
        'mutant': """router.get('/:id/groups', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!PRINCIPAL_ID_PATTERN.test(req.params.id)) {
    sendApiError(res, 400, 'INVALID_PRINCIPAL_ID', 'principal id must be a full UUID');
    return;
  }
  const isOwn = true;
  if (!isOwn && !requireManageAuthority(req, res)) return;""",
        'expect_failure': 'GET /principals/:id/groups & GET /groups/:id/members enforce own-or-manage ceiling',
    },
]


def run_suite(work_root: Path) -> tuple[int, str]:
    env = dict(os.environ)
    proc = subprocess.run(
        ['npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/^$/', '--runTestsByPath', 'src/__tests__/accessMapV2LinksLive.test.ts'],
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
            print(f"ERROR: control {ctrl['name']} anchor matched {count} times in {ctrl['file']}", file=sys.stderr)
            return 2

    if args.describe:
        for ctrl in CONTROLS:
            print(f"{ctrl['name']}: {ctrl['file']} -> expects {ctrl['expect_failure']}")
        print(f"PASS --describe ({len(CONTROLS)} controls, every anchor unique)")
        return 0

    if not os.environ.get('RELAYHALL_TEST_DB_URL'):
        print('ERROR: RELAYHALL_TEST_DB_URL is required', file=sys.stderr)
        return 2

    with disposable_checkout(ROOT) as work:
        rc, out = run_suite(work)
        if rc != 0:
            print(out)
            print('ERROR: baseline suite failed before mutations', file=sys.stderr)
            return 1

        for ctrl in CONTROLS:
            path = work / ctrl['file']
            original = path.read_text()
            try:
                path.write_text(original.replace(ctrl['anchor'], ctrl['mutant'], 1))
                rc, out = run_suite(work)
                if rc == 0:
                    print(f"SURVIVED: {ctrl['name']} did not fail suite!", file=sys.stderr)
                    return 1
                if ctrl['expect_failure'] not in out:
                    print(f"WRONG FAILURE for {ctrl['name']}: expected {ctrl['expect_failure']}\\n{out[-1500:]}", file=sys.stderr)
                    return 1
                print(f"KILLED {ctrl['name']}")
            finally:
                path.write_text(original)

        rc, out = run_suite(work)
        if rc != 0:
            print(out)
            print('ERROR: post-restore verification failed', file=sys.stderr)
            return 1
        print(f"PASS: {len(CONTROLS)}/{len(CONTROLS)} controls killed cleanly and baseline restored")
        return 0


if __name__ == '__main__':
    raise SystemExit(main())
