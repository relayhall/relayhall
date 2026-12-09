#!/usr/bin/env python3
"""Mutation drill for CTE-backed Task list reads (card 0a0c9ef6).

Runs each control in a disposable copy of `backend/` so the working tree is
never edited. Fast mode (default) exercises `src/__tests__/taskReadListCte.test.ts`.
When `--live` (and `RELAYHALL_TEST_DB_URL`) is given, it also runs
`src/__tests__/taskReadListCteParityLive.test.ts` against PostgreSQL 16.
"""
import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / 'backend'
UNIT_SUITE = 'src/__tests__/taskReadListCte.test.ts'
LIVE_SUITE = 'src/__tests__/taskReadListCteParityLive.test.ts'

CONTROLS = [
    {
        'id': 'bypass-renderTaskScope-cte',
        'file': 'src/services/TaskManagerDB.ts',
        'target': 'if (authorization.renderWithCtes) {',
        'replacement': 'if (false && authorization.renderWithCtes) {',
        'suite': UNIT_SUITE,
    },
    {
        'id': 'drop-materialized-restricted-phases',
        'file': 'src/services/AuthorizationService.ts',
        'target': '_tr_restricted_phases(id) AS MATERIALIZED (',
        'replacement': '_tr_restricted_phases(id) AS (',
        'suite': UNIT_SUITE,
    },
    {
        'id': 'drop-synthetic-obo-project-filter',
        'file': 'src/services/AuthorizationService.ts',
        'target': 'if (chain[0].syntheticOboLink === true && Array.isArray(chain[0].venueProjectFilterIds)) {',
        'replacement': 'if (false && chain[0].syntheticOboLink === true && Array.isArray(chain[0].venueProjectFilterIds)) {',
        'suite': UNIT_SUITE,
    },
    {
        'id': 'drop-listScope-renderWithCtes',
        'file': 'src/services/AuthorizationRepository.ts',
        'target': "...(type === 'task' && action === 'read'",
        'replacement': "...(false && type === 'task' && action === 'read'",
        'suite': UNIT_SUITE,
    },
    {
        'id': 'weaken-restricted-phase-guard',
        'file': 'src/services/AuthorizationService.ts',
        'target': '(${phaseCol} IS NULL OR ${phaseCol} NOT IN (SELECT _rp.id FROM _tr_restricted_phases _rp))',
        'replacement': 'TRUE',
        'suite': 'live_or_unit',
    },
    {
        'id': 'drop-cte-shepherd-selectability',
        'file': 'src/services/AuthorizationService.ts',
        'target': 'actingArms.push(`(${shepherdEq} AND ${selectionArmSqlByExpr(idCol, \'shepherd\', shepherdCol)})`);',
        'replacement': 'actingArms.push(shepherdEq);',
        'suite': 'live_or_unit',
    },
    {
        'id': 'drop-cte-shepherd-agent-selectability',
        'file': 'src/services/AuthorizationService.ts',
        'target': 'actingArms.push(`(${armSql} AND ${boundTaskSelectionArmSql(`${actingParam()!}::uuid`, \'shepherd\')})`);',
        'replacement': 'actingArms.push(armSql);',
        'suite': 'live_or_unit',
    },
    {
        'id': 'drop-cte-verifier-selectability',
        'file': 'src/services/AuthorizationService.ts',
        'target': 'actingArms.push(`(${verifierEq} AND ${selectionArmSqlByExpr(idCol, \'verifier\', verifierCol)})`);',
        'replacement': 'actingArms.push(verifierEq);',
        'suite': 'live_or_unit',
    },
    {
        'id': 'drop-cte-verifier-agent-selectability',
        'file': 'src/services/AuthorizationService.ts',
        'target': "          ? `(${agentSql} AND ${boundTaskSelectionArmSql(`${actingParam()!}::uuid`, 'verifier')})`",
        'replacement': '          ? agentSql',
        'suite': 'live_or_unit',
    },
    {
        'id': 'drop-cte-role-link-selectability',
        'file': 'src/services/GrantService.ts',
        'target': "`AND ${roleLinkSelectionAllowedSql('role_link', 'role_task')}`;",
        'replacement': "'';",
        'suite': 'live_or_unit',
    },
]


def run_jest(work_backend: Path, suite: str, live_url: str | None) -> tuple[int, str]:
    env = os.environ.copy()
    cmd = ['npx', 'jest', '--runInBand']
    if live_url and 'Live' in suite:
        env['RELAYHALL_TEST_DB_URL'] = live_url
        cmd += ['--testPathIgnorePatterns=/node_modules/', '--runTestsByPath', suite]
    else:
        cmd.append(suite)
    proc = subprocess.run(cmd, cwd=work_backend, env=env, capture_output=True, text=True, timeout=180)
    return proc.returncode, proc.stdout + '\n' + proc.stderr


def main() -> int:
    parser = argparse.ArgumentParser(description='Mutation drill for 0a0c9ef6 CTE Task list reads.')
    parser.add_argument('--describe', action='store_true', help='Verify every control anchor without executing Jest.')
    parser.add_argument('--live', action='store_true', help='Also run live PG16 parity controls via RELAYHALL_TEST_DB_URL.')
    parser.add_argument('--output-dir', type=Path, help='Directory to write JSON drill receipt.')
    args = parser.parse_args()

    for ctrl in CONTROLS:
        src = (BACKEND / ctrl['file']).read_text()
        if ctrl['target'] not in src:
            raise SystemExit(f"Control {ctrl['id']}: anchor not found in {ctrl['file']}")

    if args.describe:
        print(json.dumps({'controls': [c['id'] for c in CONTROLS], 'status': 'anchors_ok'}, indent=2))
        return 0

    live_url = os.environ.get('RELAYHALL_TEST_DB_URL') if args.live else None
    results = []

    with tempfile.TemporaryDirectory(prefix='0a0c9ef6-mut-') as tmp:
        work_backend = Path(tmp) / 'backend'
        shutil.copytree(BACKEND / 'src', work_backend / 'src')
        for fname in ('package.json', 'tsconfig.json', 'jest.config.js'):
            if (BACKEND / fname).exists():
                shutil.copy2(BACKEND / fname, work_backend / fname)
        nm = BACKEND / 'node_modules'
        if nm.exists():
            os.symlink(nm.resolve() if nm.is_symlink() else nm, work_backend / 'node_modules')

        # Baseline must be green
        rc, out = run_jest(work_backend, UNIT_SUITE, None)
        if rc != 0:
            raise SystemExit(f'Baseline unit suite failed:\n{out}')
        if live_url:
            rc_l, out_l = run_jest(work_backend, LIVE_SUITE, live_url)
            if rc_l != 0:
                raise SystemExit(f'Baseline live suite failed:\n{out_l}')

        for ctrl in CONTROLS:
            fpath = work_backend / ctrl['file']
            orig = fpath.read_text()
            mutated = orig.replace(ctrl['target'], ctrl['replacement'])
            assert mutated != orig, ctrl['id']
            fpath.write_text(mutated)
            try:
                suites = [UNIT_SUITE]
                if live_url and ctrl['suite'] == 'live_or_unit':
                    suites.append(LIVE_SUITE)
                killed = False
                for suite in suites:
                    rc, out = run_jest(work_backend, suite, live_url)
                    if rc != 0 and 'FAIL ' in out:
                        killed = True
                        break
                verdict = 'KILLED' if killed else 'SURVIVED'
                results.append({'id': ctrl['id'], 'verdict': verdict})
                print(f"{ctrl['id']}: {verdict}")
                if not killed:
                    raise SystemExit(f"Mutant {ctrl['id']} survived!\n{out}")
            finally:
                fpath.write_text(orig)

    summary = {'total': len(results), 'killed': sum(1 for r in results if r['verdict'] == 'KILLED'), 'results': results}
    if args.output_dir:
        args.output_dir.mkdir(parents=True, exist_ok=True)
        (args.output_dir / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    print(json.dumps(summary))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
