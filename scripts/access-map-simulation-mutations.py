#!/usr/bin/env python3
"""AM2-7 Simulation Engine mutation proofs (Part II §B.2 & E1299/E1300):
- m1-count-from-raw-relation: drops simulator SQL admission so counts leak hidden objects
- m2-simulate-without-write-decider: drops ObjectRoleService S1 decider check in simulateSummary
- m3-item-list-to-bearer: drops LOGIN_SESSION_REQUIRED guard on /access-map/simulate/items (E1300)
- m4-assumption-reaches-neighbours-census: injects assumeSimulation into AccessMapService.neighbours (E1299)
- m5-restore-48-id-cap: caps countWithAssumption at LIMIT 48 (gap 4 regression)
"""
import argparse
import os
import pathlib
from drill_copy import disposable_checkout
import subprocess
import sys

REPO = pathlib.Path(__file__).resolve().parent.parent
EXPLORER = REPO / 'backend' / 'src' / 'services' / 'AccessExplorerService.ts'
MAP_SERVICE = REPO / 'backend' / 'src' / 'services' / 'AccessMapService.ts'

MUTANTS = {
    'm1-count-from-raw-relation': {
        'file': EXPLORER,
        'target': '      whereSql: `(${simulatorArm.sql}) AND (${afterClause})${deltaClause}`,',
        'replacement': '      whereSql: `(TRUE) AND (${afterClause})${deltaClause}`,',
        'description': 'Count from candidate relation without simulator SQL admission (R2/S2 failure)',
        'suite': 'src/__tests__/accessMapV2SimulationLive.test.ts',
    },
    'm2-simulate-without-write-decider': {
        'file': MAP_SERVICE,
        'target': '        await objectRoleService.checkSimulateShare(client, decider.objRoleCtx, targetType, targetId, upserts, spec.role);',
        'replacement': '        void objectRoleService;',
        'description': 'Simulate objectRole/phaseRole without calling the check-only write decider (S1 failure)',
        'suite': 'src/__tests__/accessMapV2SimulationLive.test.ts',
    },
    'm3-item-list-to-bearer': {
        'file': MAP_SERVICE,
        'target': "    if (!ctx.viewer.loginSession) {\n      throw new AccessMapError(403, 'LOGIN_SESSION_REQUIRED', 'Simulation item lists require a login session (bearers receive per-type counts only)');\n    }",
        'replacement': "    if (false && !ctx.viewer.loginSession) {\n      throw new AccessMapError(403, 'LOGIN_SESSION_REQUIRED', 'Simulation item lists require a login session (bearers receive per-type counts only)');\n    }",
        'description': 'Allow bearer credentials to read /access-map/simulate/items (E1300 QB(a) failure)',
        'suite': 'src/__tests__/accessMapV2SimulationLive.test.ts',
    },
    'm4-assumption-reaches-neighbours-census': {
        'file': MAP_SERVICE,
        'target': '  async neighbours(\n    ctx: MapViewerContext,',
        'replacement': '  async neighbours(\n    ctx: MapViewerContext,\n    assumeSimulation?: unknown,',
        'description': 'Pass assumeSimulation into AccessMapService.neighbours (E1299 AST census catches immediately)',
        'suite': 'src/__tests__/accessMapCensus.test.ts',
    },
    'm5-restore-48-id-cap': {
        'file': EXPLORER,
        'target': '    const res = await queryable.query(`SELECT COUNT(*)::int AS cnt FROM ${spec.from} WHERE ${spec.whereSql}`, spec.params);',
        'replacement': '    const res = await queryable.query(`SELECT COUNT(*)::int AS cnt FROM (SELECT 1 FROM ${spec.from} WHERE ${spec.whereSql} LIMIT 48) capped`, spec.params);',
        'description': 'Restore the 48-id cut inside countWithAssumption (gap 4 regression)',
        'suite': 'src/__tests__/accessMapV2SimulationLive.test.ts',
    },
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--describe', action='store_true')
    ap.add_argument('--mutant', choices=sorted(MUTANTS.keys()))
    args = ap.parse_args()

    for name, m in MUTANTS.items():
        text = m['file'].read_text(encoding='utf-8')
        assert text.count(m['target']) == 1, f"expected unique anchor for {name} in {m['file']}"

    if args.describe:
        for name, m in MUTANTS.items():
            print(f"{name}: {m['description']}")
        return

    with disposable_checkout(REPO) as work:
        selected = [args.mutant] if args.mutant else list(MUTANTS.keys())
        for name in selected:
            m = MUTANTS[name]
            orig = m['file'].read_text(encoding='utf-8')
            m['file'].write_text(orig.replace(m['target'], m['replacement'], 1), encoding='utf-8')
            try:
                res = subprocess.run(
                    ['npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/^$/', '--runTestsByPath', m['suite']],
                    cwd=str(work / 'backend'),
                    env=os.environ.copy(),
                )
                if res.returncode == 0:
                    print(f'SURVIVED: {name}')
                    sys.exit(1)
                print(f'KILLED: {name} (exit={res.returncode})')
            finally:
                target.write_text(orig, encoding='utf-8')


if __name__ == '__main__':
    main()
