#!/usr/bin/env python3
import argparse
import os
import pathlib
from drill_copy import disposable_checkout
import subprocess
import sys

REPO = pathlib.Path(__file__).resolve().parent.parent
SERVICE = REPO / 'backend' / 'src' / 'services' / 'AccessMapService.ts'
MIGRATION = REPO / 'backend' / 'src' / 'migrations' / '221_access_map_authority_epoch.sql'

MUTANTS = {
    'm1-serve-cached-row-without-reconfirmation': {
        'file': SERVICE,
        'target': '        if (await this.confirmCachedNeighboursHit(ctx, seed, cached, overBudget)) {\n          return cached;\n        }',
        'replacement': '        if ((await this.confirmCachedNeighboursHit(ctx, seed, cached, overBudget)) || Boolean(cached)) {\n          return cached;\n        }',
        'description': 'Serve cached neighbours row even when point re-confirmation disagrees',
    },
    'm2-drop-grants-epoch-trigger': {
        'file': MIGRATION,
        'target': "    'grants',\n",
        'replacement': '',
        'description': 'Drop grants statement-level trigger from 221 authority_epoch triggers',
    },
}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--describe', action='store_true')
    ap.add_argument('--mutant', choices=sorted(MUTANTS.keys()))
    args = ap.parse_args()

    for name, m in MUTANTS.items():
        text = m['file'].read_text(encoding='utf-8')
        assert m['target'] in text, f"anchor missing for {name} in {m['file']}"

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
                    ['npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/^$/', '--runTestsByPath', 'src/__tests__/accessMapV2CacheLive.test.ts'],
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
