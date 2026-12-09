#!/usr/bin/env python3
"""SD-C3 (178f9aa3): mutation drill for enforcement switch gating, switch-on clearing, preserved fields, and dual notifications."""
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
SUITES = ['src/__tests__/connectorSelectabilitySwitchLive.test.ts']

T_GATE = 'SD-C3 (178f9aa3): Enforcement switch, preflight & atomic switch-on re-validation live PG16 suite enforces admin login-session + step-up on switch routes while keeping settings read accessible and MCP write-free'
T_SWITCH = 'SD-C3 (178f9aa3): Enforcement switch, preflight & atomic switch-on re-validation live PG16 suite switch-on upgrades passing defaults/Tasks to real basis, clears failing default (stopping new Tasks & preserving model/effort/personality) and failing Task namings (notifying owner + namer), leaving 0 open legacy namings'

NOT_AN_ASSERTION = re.compile(
    r'relation .* does not exist|syntax error at or near|Cannot find module|TS\\d+:|'
    r'database .* does not exist|ECONNREFUSED|connect ETIMEDOUT',
)

CONTROLS = [
    (
        'bypass platform admin login-session guard on GET /selectability/settings/preflight',
        'backend/src/routes/services.ts',
        """    if (!isPlatformAdminSession({ actor, authMethod: req.authMethod, scopes: req.scopes, sessionRole: req.sessionRole })) {
      sendApiError(res, 403, 'CONNECTOR_ADMIN_SESSION_REQUIRED', 'Reading Connector selectability preflight requires an administrator login session');
      return;
    }""",
        """    if (false && !isPlatformAdminSession({ actor, authMethod: req.authMethod, scopes: req.scopes, sessionRole: req.sessionRole })) {
      sendApiError(res, 403, 'CONNECTOR_ADMIN_SESSION_REQUIRED', 'Reading Connector selectability preflight requires an administrator login session');
      return;
    }""",
        {T_GATE},
    ),
    (
        'bypass platform admin guard inside ConnectorSelectabilitySettingsService.setEnforcementSwitch',
        'backend/src/services/ConnectorSelectabilitySettingsService.ts',
        """      || !isPlatformAdminSession({
        actor: input.actor,
        authMethod: input.authMethod,
        scopes: input.scopes,
        sessionRole: input.sessionRole,
      })""",
        """      || (false && !isPlatformAdminSession({
        actor: input.actor,
        authMethod: input.authMethod,
        scopes: input.scopes,
        sessionRole: input.sessionRole,
      }))""",
        {T_GATE},
    ),
    (
        'skip clearing failing open Task namings on switch-on',
        'backend/src/services/ConnectorSelectabilitySettingsService.ts',
        """      } else {
        await clearConnectorNamingForTaskRoleTx(client, item.taskId, item.role, {
          actor: input.auditActor,
          reason: 'SD-C3 (Amendment 1 E1380): cleared failing post-clearing Task Connector naming at enforcement switch-on',
        });""",
        """      } else {
        void clearConnectorNamingForTaskRoleTx;
        await client.query(`DELETE FROM task_role_namings WHERE target_type = 'task' AND target_id = $1::uuid AND role = $2`, [item.taskId, item.role]);""",
        {T_SWITCH},
    ),
    (
        'wipe model/effort/personality_id when switch-on clears failing Task role profile',
        'backend/src/services/ConnectorSelectabilityClearingService.ts',
        # Re-anchored: 599413f8 inserted the Warrant-clearing lines between
        # parameters and set_by_principal_id; the preserved-fields rule is unchanged.
        """              options = '{}'::jsonb,
              parameters = '{}'::jsonb,
              -- card ad038133 round 2 (B4): the Warrant goes with the Connector it was held by.
              warrant_id = NULL,
              set_by_principal_id = $3::uuid,""",
        """              options = '{}'::jsonb,
              parameters = '{}'::jsonb,
              -- card ad038133 round 2 (B4): the Warrant goes with the Connector it was held by.
              warrant_id = NULL,
              model = NULL,
              effort = NULL,
              personality_id = NULL,
              set_by_principal_id = $3::uuid,""",
        {T_SWITCH},
    ),
    (
        'drop notification to naming person when switch-on clears failing Task naming',
        'backend/src/services/ConnectorSelectabilitySettingsService.ts',
        """        if (item.namedByPrincipalId && !notifyRecipients.includes(item.namedByPrincipalId)) {
          notifyRecipients.push(item.namedByPrincipalId);
        }""",
        """        if (item.namedByPrincipalId && !notifyRecipients.includes(item.namedByPrincipalId)) {
          void 0;
        }""",
        {T_SWITCH},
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
    out = Path(out_dir) if out_dir else Path(tempfile.mkdtemp(prefix='sdc3-mut-out-'))
    out.mkdir(parents=True, exist_ok=True)
    copy = Path(tempfile.mkdtemp(prefix='sdc3-mut-tree-'))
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
