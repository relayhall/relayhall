#!/usr/bin/env python3
"""Runner identity A-7 / V-219 N1: in-tree mutation drill for the invoker-disclosure doors
(bearer refusal, owner widens, no step-up, non-owner concealment, push back on, audit,
incomplete approved spec N4, and kept-inactive narrowing guidance N2)."""
from __future__ import annotations

import argparse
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

T_INCOMPLETE = (
    '(B) connector.invoker_disclosure (B2) '
    'an approved disclosure spec missing any required field is refused instead of falling back to defaults (V-207 N2)'
)
T_READ = (
    '(D) the A-7 direct doors: GET and PUT /services/:id/invoker-disclosure '
    'the read: the Connector itself, its owner and an administrator; ids only; anyone else as an absent Connector'
)
T_BEARER = (
    '(D) the A-7 direct doors: GET and PUT /services/:id/invoker-disclosure '
    'a bearer never writes: refused with the request door named for readable services, 404 for unreadable (V-219 N3)'
)
T_OWNER_WIDENS = (
    '(D) the A-7 direct doors: GET and PUT /services/:id/invoker-disclosure '
    'the owner cannot widen directly (403, pointed at the request), and another Account is concealed'
)
T_WIDEN_STEPUP = (
    '(D) the A-7 direct doors: GET and PUT /services/:id/invoker-disclosure '
    'an administrator widens only with a step-up bound to the act and the Connector; the change is audited without the Group list'
)
T_OWNER_NARROWS = (
    '(D) the A-7 direct doors: GET and PUT /services/:id/invoker-disclosure '
    'the owner narrows immediately, without approval or step-up; push off; push back on is refused for everyone'
)
T_KEPT_INACTIVE = (
    '(D) the A-7 direct doors: GET and PUT /services/:id/invoker-disclosure '
    'narrowing a Group list with a kept Group that became inactive says to remove it too, and removing it succeeds (V-219 N2)'
)

NOT_AN_ASSERTION = re.compile(
    r'relation .* does not exist|syntax error at or near|Cannot find module|TS\d+:|'
    r'database .* does not exist|ECONNREFUSED|connect ETIMEDOUT',
)

CONTROLS = [
    (
        'withdraw bearer-only refusal on PUT /services/:id/invoker-disclosure',
        'backend/src/routes/services.ts',
        "    if (!isLoginSessionKind(req.authMethod)) {\n      refuseHumanAct(req, res, 'X16', {",
        "    if (!isLoginSessionKind(req.authMethod) && process.env.RH_MUT_NEVER === 'yes') {\n      refuseHumanAct(req, res, 'X16', {",
        {T_BEARER},
    ),
    (
        'withdraw administrator requirement when owner widens',
        'backend/src/services/InvokerDisclosureSettingsService.ts',
        "        if (standing !== 'administrator') {\n          throw doorError(403, 'INVOKER_DISCLOSURE_WIDEN_REQUIRES_ADMINISTRATOR',",
        "        if (standing !== 'administrator' && process.env.RH_MUT_NEVER === 'yes') {\n          throw doorError(403, 'INVOKER_DISCLOSURE_WIDEN_REQUIRES_ADMINISTRATOR',",
        {T_OWNER_WIDENS},
    ),
    (
        'withdraw step-up requirement when administrator widens',
        'backend/src/services/InvokerDisclosureSettingsService.ts',
        "      if (widens.length > 0) {\n        if (standing !== 'administrator') {",
        "      if (widens.length > 0 && !(process.env.RH_MUT_NEVER === undefined && standing === 'administrator')) {\n        if (standing !== 'administrator') {",
        {T_WIDEN_STEPUP},
    ),
    (
        'withdraw non-owner concealment on GET /services/:id/invoker-disclosure',
        'backend/src/services/InvokerDisclosureSettingsService.ts',
        "    const standing = standingFor(connector, caller);\n    if (!standing) throw concealed();\n    return { serviceId: connector.id, standing, ...connector.disclosure };",
        "    const standing = standingFor(connector, caller) ?? 'connector';\n    return { serviceId: connector.id, standing, ...connector.disclosure };",
        {T_READ},
    ),
    (
        'withdraw push-back-on refusal on PUT /services/:id/invoker-disclosure',
        'backend/src/services/InvokerDisclosureSettingsService.ts',
        "      if (!before.pushEnabled && after.pushEnabled) {",
        "      if (!before.pushEnabled && after.pushEnabled && process.env.RH_MUT_NEVER === 'yes') {",
        {T_OWNER_NARROWS},
    ),
    (
        'withdraw audit row write on direct invoker-disclosure change',
        'backend/src/services/InvokerDisclosureSettingsService.ts',
        "      await auditService.record({\n        action: INVOKER_DISCLOSURE_CHANGED_AUDIT,",
        "      if (process.env.RH_MUT_NEVER === 'yes') await auditService.record({\n        action: INVOKER_DISCLOSURE_CHANGED_AUDIT,",
        {T_WIDEN_STEPUP, T_OWNER_NARROWS},
    ),
    (
        'withdraw incomplete approved spec refusal in applyDisclosure (V-207 N2)',
        'backend/src/services/InvokerDisclosureChangeTargets.ts',
        "    || typeof approved.pushEnabled !== 'boolean'\n  ) {",
        "    || (process.env.RH_MUT_NEVER === 'yes' && typeof approved.pushEnabled !== 'boolean')\n  ) {",
        {T_INCOMPLETE},
    ),
    (
        'withdraw remove-it-too guidance when narrowing keeps an inactive Group (V-219 N2)',
        'backend/src/services/InvokerDisclosureChangeTargets.ts',
        "    if (keptInactive.length > 0) {",
        "    if (keptInactive.length > 0 && process.env.RH_MUT_NEVER === 'yes') {",
        {T_KEPT_INACTIVE},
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
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--describe', action='store_true', help='Verify source anchors only and exit')
    parser.add_argument('--output-dir', help='Directory to write mutation receipts')
    args = parser.parse_args()

    if args.describe:
        check_anchors(ROOT)
        for name, rel, _o, _n, exp in CONTROLS:
            print(f'{name}  [{rel}]  -> {len(exp)} test(s)')
        print(f'{len(CONTROLS)} controls, every anchor found exactly once')
        return 0

    raw = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    if not raw:
        raise RuntimeError('RELAYHALL_TEST_DB_URL is required')

    before = fingerprint()
    out_dir = args.output_dir or os.environ.get('MUTATION_OUT')
    created_tmp = out_dir is None
    out = Path(out_dir) if out_dir else Path(tempfile.mkdtemp(prefix='invoker-disclosure-mut-out-'))
    out.mkdir(parents=True, exist_ok=True)
    copy = Path(tempfile.mkdtemp(prefix='invoker-disclosure-mut-tree-'))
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
            raise RuntimeError('tree changed while running drill')
        print(f'DONE: {len(CONTROLS)}/{len(CONTROLS)} controls killed exact tests; tree unchanged.')
        return 0
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        if created_tmp:
            shutil.rmtree(out, ignore_errors=True)


if __name__ == '__main__':
    raise SystemExit(main())
