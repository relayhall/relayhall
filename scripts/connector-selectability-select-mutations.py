#!/usr/bin/env python3
"""SD-C2 (5069f32e): mutation drill for naming, claim re-check, unrestricted trap, switch-off, and concealment."""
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

ROOT = Path(__file__).resolve().parent.parent
SUITES = ['src/__tests__/connectorSelectabilityEnforceLive.test.ts']

T8 = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 (T8) enforces selectability across all 3 roles and all naming paths (REST, MCP, CLI) including Blueprint instantiator vs author & admin non-person exception'
T8C = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 (T8c) concealment parity: unreadable personal/on_approval Connector matches nonexistent UUID byte-for-byte on every path'
T9 = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 (T9) downgrade/revoke re-check blocks arm, rearm, claim, lease renewal, all 5 Agent mint doors (without lapsing), wakes, and authorization'
T10 = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 (T10 & T15) covers on_approval lifecycle, dedupe, withdraw, expiry, supersession, revoke, shared workflow, and T15 task.roles approver'
T11 = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 (T11) when connectorSelectabilityEnforced = FALSE nothing refuses, legacy basis recorded, would_refuse audit + Amendment 1 note surfaced'
R2_1 = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 Round 2 (1): PATCH { executionProfile/roleProfiles, autoStart: true } validates selections AFTER writing them and rolls back atomically on invalid'
R2_2 = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 Round 2 (2): on_approval replacement preserves beforeServiceId and applies roleProfiles & scope_default_role_profiles without false staleness'
R2_3 = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 Round 2 (3): CONNECTOR_SELECTION_INVALID details & message concealment parity across arm, rearm, claim, orchestration, mint & roles'
R2_4 = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 Round 2 (4): admin session naming non-person-owned Connector via roleProfiles.shepherd & roleProfiles field concealment parity'
R2_5 = 'SD-C2 (5069f32e): Connector selectability naming & runtime enforcement live PG16 suite SD-C2 Round 2 (5): MCP relayhall_task_create & relayhall_task_update surface pendingApprovals & pendingApproval'

NOT_AN_ASSERTION = re.compile(
    r'relation .* does not exist|syntax error at or near|Cannot find module|TS\\d+:|'
    r'database .* does not exist|ECONNREFUSED|connect ETIMEDOUT',
)

CONTROLS = [
    (
        'drop implementer role selectability evaluation',
        'backend/src/services/ConnectorSelectabilityService.ts',
        """    if (!service) return { isConnector: false };

    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);""",
        """    if (!service) return { isConnector: false };
    if (input.role === 'implementer') return { isConnector: false };

    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);""",
        {T8, T9, T10, T11, R2_1, R2_2, R2_3, R2_5},
    ),
    (
        'drop shepherd role selectability evaluation',
        'backend/src/services/ConnectorSelectabilityService.ts',
        """    if (!service) return { isConnector: false };

    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);""",
        """    if (!service) return { isConnector: false };
    if (input.role === 'shepherd') return { isConnector: false };

    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);""",
        {T8, T9, T10, R2_1, R2_2, R2_4},
    ),
    (
        'drop verifier role selectability evaluation',
        'backend/src/services/ConnectorSelectabilityService.ts',
        """    if (!service) return { isConnector: false };

    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);""",
        """    if (!service) return { isConnector: false };
    if (input.role === 'verifier') return { isConnector: false };

    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);""",
        {T8, T9, R2_2},
    ),
    (
        'drop claim re-check in decideClaim (wake suppression alone must fail T9)',
        'backend/src/services/TaskManagerDB.ts',
        """        const invalidClaim = await connectorSelectabilityService.invalidRolesForTask(client, taskId, ['implementer']);
        if (invalidClaim.length > 0) {""",
        """        const invalidClaim: Array<{ role: 'implementer'; serviceId: string }> = [];
        if (invalidClaim.length > 0) {""",
        {T9},
    ),
    (
        'treat visibility_tier = unrestricted as shared',
        'backend/src/services/ConnectorSelectabilityService.ts',
        """      `SELECT id::text AS id, slug, name, kind, status, selectability, principal_id::text AS principal_id
         FROM services
        WHERE id = $1::uuid AND kind IN ('connector', 'gateway')`,""",
        """      `SELECT id::text AS id, slug, name, kind, status, CASE WHEN visibility_tier = 'unrestricted' THEN 'shared' ELSE selectability END AS selectability, principal_id::text AS principal_id
         FROM services
        WHERE id = $1::uuid AND kind IN ('connector', 'gateway')`,""",
        {T8},
    ),
    (
        'enforce selectability even while connectorSelectabilityEnforced = FALSE',
        'backend/src/services/ConnectorSelectabilityService.ts',
        """    if (!service) return { isConnector: false };

    const enforced = await connectorSelectabilitySettingsService.isEnforced(q);""",
        """    if (!service) return { isConnector: false };

    const enforced = true;""",
        {T11},
    ),
    (
        'break 403 vs 422 concealment parity on unreadable personal Connector',
        'backend/src/services/ConnectorSelectabilityService.ts',
        """export async function canReadConnectorService(
  q: Queryable,
  actor: AuthorizationActor | null,
  serviceId: string,
): Promise<boolean> {
  const readable = await readableConnectorServiceIds(q, actor, [serviceId]);""",
        """export async function canReadConnectorService(
  q: Queryable,
  actor: AuthorizationActor | null,
  serviceId: string,
): Promise<boolean> {
  if (q && serviceId) return true;
  const readable = await readableConnectorServiceIds(q, actor, [serviceId]);""",
        {T8C, R2_3, R2_4},
    ),
]


def check_anchors(root: Path) -> None:
    for name, rel, old, _new, _expected in CONTROLS:
        text = (root / rel).read_text(encoding='utf-8')
        count = text.count(old)
        if count != 1:
            raise AssertionError(f'control {name!r}: expected 1 anchor match in {rel}, found {count}')


def fingerprint() -> dict[str, str]:
    tracked = set()
    for rel in {c[1] for c in CONTROLS}:
        tracked.add(rel)
    return {
        rel: hashlib.sha256((ROOT / rel).read_bytes()).hexdigest()
        for rel in sorted(tracked)
    }


def run_suites(root: Path, out: Path, tag: str, env: dict[str, str]) -> dict:
    report = out / f'{tag}.json'
    cmd = [
        'npx', 'jest', '--runInBand', '--json', f'--outputFile={report}',
        '--testPathIgnorePatterns=/node_modules/',
        '--runTestsByPath', *SUITES,
    ]
    proc = subprocess.run(cmd, cwd=root / 'backend', env=env, capture_output=True, text=True)
    if not report.exists():
        raise RuntimeError(f'{tag}: jest produced no report (rc={proc.returncode}):\n{proc.stdout}\n{proc.stderr}')
    return json.loads(report.read_text(encoding='utf-8'))


def outcomes(report: dict) -> dict[str, tuple[str, str]]:
    out = {}
    for suite in report.get('testResults', []):
        assertions = suite.get('assertionResults', [])
        if not assertions and suite.get('status') == 'failed':
            raise RuntimeError(f"suite failed before running assertions: {suite.get('message', '')}")
        for t in assertions:
            out[t['fullName']] = (t['status'], '\n'.join(t.get('failureMessages', [])))
    return out


def main() -> int:
    if '--describe' in sys.argv:
        check_anchors(ROOT)
        for name, rel, _o, _n, expected in CONTROLS:
            print(f'{name}  [{rel}]  -> {len(expected)} test(s)')
        print(f'{len(CONTROLS)} controls, every anchor found exactly once')
        return 0

    raw = os.environ.get('RELAYHALL_TEST_DB_URL')
    if not raw:
        print('RELAYHALL_TEST_DB_URL is required', file=sys.stderr)
        return 2

    check_anchors(ROOT)
    before = fingerprint()
    out_arg = next((sys.argv[i + 1] for i, a in enumerate(sys.argv) if a == '--output-dir' and i + 1 < len(sys.argv)), None)
    created_tmp = out_arg is None
    out = Path(out_arg) if out_arg else Path(tempfile.mkdtemp(prefix='sdc2-mut-out-'))
    out.mkdir(parents=True, exist_ok=True)
    copy = Path(tempfile.mkdtemp(prefix='sdc2-mut-copy-'))
    try:
        for top in ('backend', 'cli'):
            src = ROOT / top
            if not src.exists():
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
