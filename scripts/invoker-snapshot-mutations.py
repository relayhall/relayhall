#!/usr/bin/env python3
"""Runner identity S2 (A-9): mutation drill for armed-snapshot comparison, all four compared fields,
snapshot refresh on re-arm, and retry->delegated downgrade on edit."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SUITES = ['src/__tests__/runnerInvokerIdentityLive.test.ts']

T_DELEG = (
    '(A) every A-1 path writes the invoker beside its audit row '
    'the Shepherd re-arms after an edit: delegated to its owning Account, a new snapshot, the count reset'
)
T_NO_PERSON = (
    '(A) every A-1 path writes the invoker beside its audit row '
    'no person behind the chain (a Connector no human Account owns): no invoker and no basis, the snapshot still taken (the seam)'
)
T_S2_A9 = (
    '(E) Invoker identity pull statement, JWKS, introspect, A-9 staleness, timeline & MCP (S2) '
    'enforces the full A-9 staleness matrix, no-op preservation, B-arm takeover, Shepherd non-escalation, and A-3 introspection reasons'
)

NOT_AN_ASSERTION = re.compile(
    r'relation .* does not exist|syntax error at or near|Cannot find module|TS\\d+:|'
    r'database .* does not exist|ECONNREFUSED|connect ETIMEDOUT',
)

CONTROLS = [
    (
        'withdraw snapshot staleness check in InvokerAssertionService.pullInvokerAssertion',
        'backend/src/services/InvokerAssertionService.ts',
        '      if (!snapshotsEqual(currentSnap, storedSnap) || !storedSnap) {',
        '      if ((!currentSnap && false) || !storedSnap) {',
        {T_S2_A9},
    ),
    (
        'withdraw serviceId comparison in InvokerProvenance.snapshotsEqual',
        'backend/src/services/InvokerProvenance.ts',
        '  return current.serviceId === stored.serviceId',
        '  return true',
        {T_S2_A9},
    ),
    (
        'withdraw unitRef comparison in InvokerProvenance.snapshotsEqual',
        'backend/src/services/InvokerProvenance.ts',
        '    && current.unitRef === stored.unitRef',
        '    && true',
        {T_S2_A9},
    ),
    (
        'withdraw descriptorVersion comparison in InvokerProvenance.snapshotsEqual',
        'backend/src/services/InvokerProvenance.ts',
        '    && current.descriptorVersion === stored.descriptorVersion',
        '    && true',
        {T_S2_A9},
    ),
    (
        'withdraw inputsHash comparison in InvokerProvenance.snapshotsEqual',
        'backend/src/services/InvokerProvenance.ts',
        '    && current.inputsHash === stored.inputsHash;',
        '    && true;',
        {T_DELEG, T_S2_A9},
    ),
    (
        'withdraw snapshot overwrite on re-arm in InvokerProvenance.recordInvocation',
        'backend/src/services/InvokerProvenance.ts',
        '              armed_service_id = $7, armed_unit_ref = $8, armed_descriptor_version = $9, armed_inputs_hash = $10',
        (
            '              armed_service_id = CASE WHEN tasks.armed_inputs_hash IS NULL THEN $7 ELSE tasks.armed_service_id END, '
            'armed_unit_ref = CASE WHEN tasks.armed_inputs_hash IS NULL THEN $8 ELSE tasks.armed_unit_ref END, '
            'armed_descriptor_version = CASE WHEN tasks.armed_inputs_hash IS NULL THEN $9 ELSE tasks.armed_descriptor_version END, '
            'armed_inputs_hash = COALESCE(tasks.armed_inputs_hash, $10)'
        ),
        {T_DELEG, T_NO_PERSON, T_S2_A9},
    ),
    (
        'withdraw profileEqualsSnapshot guard on Shepherd retry in InvokerProvenance.decideInvocation',
        'backend/src/services/InvokerProvenance.ts',
        '  if (facts.act === \'rearm\' && facts.actorIsAutomatedShepherd && facts.profileEqualsSnapshot',
        '  if (facts.act === \'rearm\' && facts.actorIsAutomatedShepherd && true',
        {T_DELEG, T_S2_A9},
    ),
]


def fingerprint() -> dict[str, str]:
    files = sorted({c[1] for c in CONTROLS})
    return {f: hashlib.sha256((ROOT / f).read_bytes()).hexdigest() for f in files}


def check_anchors(tree: Path) -> None:
    for name, rel, old, _new, _exp in CONTROLS:
        text = (tree / rel).read_text(encoding='utf-8')
        n = text.count(old)
        if n != 1:
            raise RuntimeError(f'{name!r} in {rel}: expected 1 anchor, found {n}')


def run_suites(copy: Path, out: Path, label: str, env: dict[str, str]) -> dict[str, Any]:
    report = out / f'{label}.json'
    cmd = ['npx', 'jest', '--runInBand', '--no-cache', '--testPathIgnorePatterns=/node_modules/',
           '--json', f'--outputFile={report}', '--runTestsByPath', *SUITES]
    proc = subprocess.run(cmd, cwd=copy / 'backend', env=env, capture_output=True, text=True)
    if not report.exists():
        raise RuntimeError(f'{label}: jest wrote no report (exit={proc.returncode}): {proc.stdout}\n{proc.stderr}')
    return json.loads(report.read_text(encoding='utf-8'))


def outcomes(data: dict[str, Any]) -> dict[str, tuple[str, str]]:
    out: dict[str, tuple[str, str]] = {}
    for suite in data.get('testResults', []):
        results = suite.get('assertionResults', [])
        if suite.get('status') == 'failed' and not results:
            raise RuntimeError(f"suite failed before running assertions: {suite.get('message', '')}")
        for a in results:
            out[a['fullName']] = (a['status'], '\n'.join(a.get('failureMessages', [])))
    return out


def main() -> int:
    if '--describe' in sys.argv[1:]:
        check_anchors(ROOT)
        for name, rel, _o, _n, exp in CONTROLS:
            print(f'{name}  [{rel}]  -> {len(exp)} test(s)')
        print(f'{len(CONTROLS)} controls, every anchor found exactly once')
        return 0

    raw = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    if not raw:
        raise RuntimeError('RELAYHALL_TEST_DB_URL is required')

    before = fingerprint()
    out_dir = os.environ.get('MUTATION_OUT')
    created_tmp = out_dir is None
    out = Path(out_dir) if out_dir else Path(tempfile.mkdtemp(prefix='invoker-s2-mut-out-'))
    out.mkdir(parents=True, exist_ok=True)
    copy = Path(tempfile.mkdtemp(prefix='invoker-s2-mut-tree-'))
    try:
        for top in ('backend', 'cli', 'scripts', '.relayhall-public-allowlist'):
            src = ROOT / top
            if not src.exists():
                continue
            if src.is_file():
                dst = copy / top
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
                continue
            for p in src.rglob('*'):
                if 'node_modules' in p.parts or '__pycache__' in p.parts or p.suffix in ('.pyc',):
                    continue
                rel = p.relative_to(ROOT)
                dst = copy / rel
                if p.is_dir():
                    dst.mkdir(parents=True, exist_ok=True)
                else:
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(p, dst)
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        check_anchors(copy)

        env = {k: v for k, v in os.environ.items() if not k.startswith(('DB_', 'PG')) and k != 'DATABASE_URL'}
        env.update(RELAYHALL_TEST_DB_URL=raw, NODE_ENV='test')

        baseline = outcomes(run_suites(copy, out, 'baseline', env))
        all_tests = set(baseline)
        red = sorted(t for t, (status, _m) in baseline.items() if status != 'passed')
        if red:
            raise RuntimeError(f'baseline is not green: {red}')

        receipts = []
        for index, (name, rel, old, new, expected) in enumerate(CONTROLS, start=1):
            path = copy / rel
            original = path.read_bytes()
            path.write_bytes(path.read_text(encoding='utf-8').replace(old, new, 1).encode('utf-8'))
            try:
                found = outcomes(run_suites(copy, out, f'control-{index:02d}', env))
            finally:
                path.write_bytes(original)
            failed = {t for t, (status, _m) in found.items() if status == 'failed'}
            passed = {t for t, (status, _m) in found.items() if status == 'passed'}
            bad = [t for t in failed if NOT_AN_ASSERTION.search(found[t][1])]
            exact = failed == expected and passed == all_tests - expected and not bad
            receipts.append({
                'control': name, 'file': rel,
                'expected': sorted(expected), 'failed': sorted(failed),
                'notAnAssertion': sorted(bad), 'exact': exact,
            })
            print(('KILLED EXACT ' if exact else 'MISMATCH ') + name, flush=True)
            if not exact:
                raise RuntimeError(f'control {name!r}: expected {sorted(expected)}, failed {sorted(failed)}, bad {sorted(bad)}')

        (out / 'receipts.json').write_text(json.dumps(receipts, indent=2), encoding='utf-8')
        after = fingerprint()
        if before != after:
            raise RuntimeError('working tree changed during mutation drill')
        print(f'ALL {len(CONTROLS)}/{len(CONTROLS)} CONTROLS KILLED EXACTLY; workspace hashes clean')
        return 0
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        if created_tmp:
            shutil.rmtree(out, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
