#!/usr/bin/env python3
"""Reproducible CS-5 (E560 §14) auth & step-up baselines + negative-control drill.

Covers:
  - Baselines: password Account, SSO Account (oidc required), local administrator
  - §14 Negative Controls:
      1. no requester
      2. Agent credential
      3. unflagged Connector
      4. another Account's Connector
      5. break-glass JWT / non-session approver
      6. deployment-hash step-up
      7. password / password-token where SSO is offered
      8. body edited after approval
      9. replayed act session
     10. revoked approver session
     11. forged cross-origin approve
     12. low-privilege Account on a root-only grant
     13. framing headers (frame-ancestors 'none' + X-Frame-Options: DENY)

Usage:
  python3 scripts/drill-cs5-auth.py --describe
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/relayhall_test \
    python3 scripts/drill-cs5-auth.py --mode local --output-dir /tmp/cs5-drill
  python3 scripts/drill-cs5-auth.py --mode live --base-url https://tst.relayhall.example.test \
    --output-dir /tmp/cs5-live
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]

ANCHORS: list[dict[str, str]] = [
    {
        'control': 'no_requester',
        'file': 'backend/src/routes/cliHandoffs.ts',
        'anchor': "refuse(res, 401, 'HANDOFF_REQUESTER_REQUIRED', 'A CLI hand-off is asked for with an enabled requester Connector credential (Authorization: Bearer rh_...)');",
        'test': 'cs5NegativeControlsLive.test.ts#4',
    },
    {
        'control': 'agent_requester_refused',
        'file': 'backend/src/routes/cliHandoffs.ts',
        'anchor': "if (principal.kind === 'agent') {",
        'test': 'cs5NegativeControlsLive.test.ts#4',
    },
    {
        'control': 'unflagged_connector_refused',
        'file': 'backend/src/routes/cliHandoffs.ts',
        'anchor': 'if (!isConnector || !flag?.cli_handoff_requester_at) {',
        'test': 'cs5NegativeControlsLive.test.ts#4',
    },
    {
        'control': 'foreign_account_connector_refused',
        'file': 'backend/src/services/CliHandoffService.ts',
        'anchor': "if (row.requested_by_credential_id !== input.credentialId) {\n      throw new CliHandoffError(403, 'HANDOFF_REQUESTER_MISMATCH', 'Exchange with the credential that started the hand-off');",
        'test': 'cs5NegativeControlsLive.test.ts#4',
    },
    {
        'control': 'break_glass_jwt_approver_refused',
        'file': 'backend/src/routes/cliHandoffs.ts',
        'anchor': "refuse(res, 403, 'HANDOFF_STORED_SESSION_REQUIRED', 'A CLI hand-off is approved in a signed-in dashboard session (a stored login session), never with a bearer or the break-glass sign-in');",
        'test': 'cs5NegativeControlsLive.test.ts#5',
    },
    {
        'control': 'break_glass_login_emits_no_session',
        'file': 'backend/src/routes/auth.ts',
        'anchor': 'breakGlass: true,',
        'test': 'cs5NegativeControlsLive.test.ts#5',
    },
    {
        'control': 'deployment_hash_step_up_refused',
        'file': 'backend/src/routes/cliHandoffs.ts',
        'anchor': 'const verified = await accountPasswordService.verify(p.handle, input.password);',
        'test': 'cs5NegativeControlsLive.test.ts#3',
    },
    {
        'control': 'password_when_sso_offered_refused',
        'file': 'backend/src/routes/cliHandoffs.ts',
        'anchor': "if (methods.includes('sso')) {",
        'test': 'cs5NegativeControlsLive.test.ts#2',
    },
    {
        'control': 'body_edited_after_approval_refused',
        'file': 'backend/src/middleware/auth.ts',
        'anchor': "if (!equalHex(digest, row.body_sha256)) return { kind: 'body-mismatch' };",
        'test': 'cs5NegativeControlsLive.test.ts#6',
    },
    {
        'control': 'replayed_act_session_refused',
        'file': 'backend/src/services/CliHandoffService.ts',
        'anchor': "`UPDATE cli_handoffs SET state = 'used', used_at = NOW()",
        'test': 'cs5NegativeControlsLive.test.ts#6',
    },
    {
        'control': 'revoked_approver_session_refused',
        'file': 'backend/src/middleware/auth.ts',
        'anchor': 'const session = row.approver_session_id ? await loginSessionService.resolveById(row.approver_session_id) : undefined;',
        'test': 'cs5NegativeControlsLive.test.ts#6',
    },
    {
        'control': 'forged_cross_origin_approve_refused',
        'file': 'backend/src/routes/cliHandoffs.ts',
        'anchor': "cliHandoffsRouter.post('/:id/approve', requireHandoffOrigin, async",
        'test': 'cs5NegativeControlsLive.test.ts#6',
    },
    {
        'control': 'low_privilege_root_grant_concealed',
        'file': 'backend/src/services/cliHandoffApproverReads.ts',
        'anchor': "export const TARGET_NOT_FOUND: HandoffTarget = Object.freeze({ status: 'not_found' }) as HandoffTarget;",
        'test': 'cs5NegativeControlsLive.test.ts#7',
    },
    {
        'control': 'framing_headers_handoff_none_deny',
        'file': 'frontend/nginx.conf',
        'anchor': 'location ^~ /dashboard/cli-handoff/ {',
        'test': 'cs5NegativeControlsLive.test.ts#8 + nginx-frame-headers.test.ts',
    },
]


def verify_anchors(root: Path) -> tuple[bool, list[dict[str, Any]]]:
    rows: list[dict[str, Any]] = []
    ok = True
    for spec in ANCHORS:
        fpath = root / spec['file']
        if not fpath.is_file():
            rows.append({**spec, 'matches': 0, 'ok': False, 'error': 'missing file'})
            ok = False
            continue
        text = fpath.read_text(encoding='utf-8')
        matches = text.count(spec['anchor'])
        passed = matches == 1
        if not passed:
            ok = False
        rows.append({
            'control': spec['control'],
            'file': spec['file'],
            'test': spec['test'],
            'matches': matches,
            'ok': passed,
        })
    return ok, rows


def require_disposable_db() -> str:
    url = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    if not url:
        raise SystemExit('RELAYHALL_TEST_DB_URL is required in --mode local (fail closed)')
    parsed = urlparse(url)
    db_name = parsed.path.lstrip('/')
    local_ok = parsed.hostname in {'127.0.0.1', 'localhost', '[::1]'} and bool(re.search(r'test|contract|fixture', db_name))
    ci_ok = os.environ.get('CI') == 'true' and parsed.hostname == 'postgres' and db_name == 'relayhall_ci'
    if parsed.scheme not in {'postgres', 'postgresql'} or db_name in {'relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod'} or not (local_ok or ci_ok):
        raise SystemExit(f'Refusing non-disposable RELAYHALL_TEST_DB_URL database: {db_name!r}')
    return url


def run_local(root: Path, output_dir: Path, include_cli_handoffs: bool) -> int:
    require_disposable_db()
    output_dir.mkdir(parents=True, exist_ok=True)
    ok_anchors, anchor_rows = verify_anchors(root)
    if not ok_anchors:
        print(json.dumps({'ok': False, 'stage': 'anchors', 'anchors': anchor_rows}, indent=2))
        return 1

    jest_cs5 = output_dir / 'cs5-negative-controls.jest.json'
    cmd_cs5 = [
        'npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
        '--runTestsByPath', 'src/__tests__/cs5NegativeControlsLive.test.ts',
        '--json', '--outputFile', str(jest_cs5),
    ]
    res_cs5 = subprocess.run(cmd_cs5, cwd=root / 'backend', text=True)

    res_cli_rc = None
    jest_cli = output_dir / 'cli-handoffs.jest.json'
    if include_cli_handoffs:
        cmd_cli = [
            'npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
            '--runTestsByPath', 'src/__tests__/cliHandoffsLive.test.ts',
            '--json', '--outputFile', str(jest_cli),
        ]
        res_cli_rc = subprocess.run(cmd_cli, cwd=root / 'backend', text=True).returncode

    res_fe = subprocess.run(
        ['npx', 'vitest', 'run', 'src/nginx-frame-headers.test.ts'],
        cwd=root / 'frontend',
        text=True,
    )

    cs5_data = json.loads(jest_cs5.read_text(encoding='utf-8')) if jest_cs5.is_file() else {}
    cli_data = json.loads(jest_cli.read_text(encoding='utf-8')) if include_cli_handoffs and jest_cli.is_file() else {}

    report = {
        'mode': 'local',
        'anchorsOk': ok_anchors,
        'anchorCount': len(anchor_rows),
        'cs5LiveSuite': {
            'exitCode': res_cs5.returncode,
            'passedTests': cs5_data.get('numPassedTests'),
            'failedTests': cs5_data.get('numFailedTests'),
            'totalTests': cs5_data.get('numTotalTests'),
            'tests': [
                {'title': a.get('fullName'), 'status': a.get('status')}
                for suite in cs5_data.get('testResults', [])
                for a in suite.get('assertionResults', [])
            ],
        },
        'cliHandoffsLiveSuite': None if not include_cli_handoffs else {
            'exitCode': res_cli_rc,
            'passedTests': cli_data.get('numPassedTests'),
            'failedTests': cli_data.get('numFailedTests'),
            'totalTests': cli_data.get('numTotalTests'),
        },
        'frontendFramingSuite': {'exitCode': res_fe.returncode},
    }
    report_path = output_dir / 'cs5-drill-report.json'
    report_path.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(f'Wrote redacted CS-5 report to {report_path}')
    overall_ok = (
        res_cs5.returncode == 0
        and res_fe.returncode == 0
        and (res_cli_rc in (None, 0))
    )
    return 0 if overall_ok else 1


def http_req(url: str, method: str = 'GET', headers: dict[str, str] | None = None, body: Any = None) -> tuple[int, dict[str, str], str]:
    data = None if body is None else json.dumps(body).encode('utf-8')
    hdrs = {'Accept': 'application/json', **(headers or {})}
    if data is not None and 'Content-Type' not in hdrs:
        hdrs['Content-Type'] = 'application/json'
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read().decode('utf-8', errors='replace')
    except urllib.error.HTTPError as err:
        return err.code, {k.lower(): v for k, v in err.headers.items()}, err.read().decode('utf-8', errors='replace')


def run_live(base_url: str, output_dir: Path) -> int:
    base = base_url.rstrip('/')
    output_dir.mkdir(parents=True, exist_ok=True)
    checks: list[dict[str, Any]] = []

    dash_status, dash_hdrs, _ = http_req(f'{base}/dashboard/')
    dash_csp = dash_hdrs.get('content-security-policy', '')
    dash_xfo = dash_hdrs.get('x-frame-options', '')
    checks.append({
        'check': 'framing_dashboard',
        'status': dash_status,
        'xFrameOptions': dash_xfo,
        'hasFrameAncestorsSelf': "frame-ancestors 'self'" in dash_csp,
        'ok': dash_status == 200 and dash_xfo.upper() == 'SAMEORIGIN' and "frame-ancestors 'self'" in dash_csp,
    })

    h_status, h_hdrs, _ = http_req(f'{base}/dashboard/cli-handoff/00000000-0000-4000-8000-000000000000')
    h_csp = h_hdrs.get('content-security-policy', '')
    h_xfo = h_hdrs.get('x-frame-options', '')
    h_cc = h_hdrs.get('cache-control', '')
    checks.append({
        'check': 'framing_cli_handoff',
        'status': h_status,
        'xFrameOptions': h_xfo,
        'cacheControl': h_cc,
        'hasFrameAncestorsNone': "frame-ancestors 'none'" in h_csp,
        'ok': h_status == 200 and h_xfo.upper() == 'DENY' and "frame-ancestors 'none'" in h_csp and 'no-store' in h_cc.lower(),
    })

    nr_status, _, nr_text = http_req(f'{base}/api/auth/cli-handoffs', 'POST', body={'act': 'grant.revoke'})
    try:
        nr_code = json.loads(nr_text).get('code')
    except Exception:
        nr_code = None
    checks.append({
        'check': 'no_requester_refused',
        'status': nr_status,
        'code': nr_code,
        'ok': nr_status == 401 and nr_code == 'HANDOFF_REQUESTER_REQUIRED',
    })

    optional_probes = [
        ('agent_requester_refused', 'CS5_AGENT_KEY', 403, 'HANDOFF_REQUESTER_AGENT'),
        ('unflagged_connector_refused', 'CS5_UNFLAGGED_KEY', 403, 'HANDOFF_REQUESTER_NOT_ENABLED'),
    ]
    for name, env_key, want_status, want_code in optional_probes:
        cred = os.environ.get(env_key, '').strip()
        if not cred:
            continue
        st, _, txt = http_req(
            f'{base}/api/auth/cli-handoffs',
            'POST',
            headers={'Authorization': f'Bearer {cred}'},
            body={
                'act': 'grant.revoke',
                'method': 'DELETE',
                'route': '/grants/00000000-0000-4000-8000-000000000000',
                'body': {},
                'codeChallenge': 'A' * 43,
                'codeChallengeMethod': 'S256',
                'clientVersion': 'cs5-live-probe',
            },
        )
        try:
            got_code = json.loads(txt).get('code')
        except Exception:
            got_code = None
        checks.append({
            'check': name,
            'status': st,
            'code': got_code,
            'ok': st == want_status and got_code == want_code,
        })

    bg_jwt = os.environ.get('CS5_BREAKGLASS_JWT', '').strip()
    if bg_jwt:
        st, _, txt = http_req(
            f'{base}/api/auth/cli-handoffs/00000000-0000-4000-8000-000000000000',
            'GET',
            headers={'Authorization': f'Bearer {bg_jwt}'},
        )
        try:
            got_code = json.loads(txt).get('code')
        except Exception:
            got_code = None
        checks.append({
            'check': 'break_glass_jwt_approver_refused',
            'status': st,
            'code': got_code,
            'ok': st == 403 and got_code == 'HANDOFF_STORED_SESSION_REQUIRED',
        })

    ok = all(c['ok'] for c in checks)
    report = {'mode': 'live', 'baseUrl': base, 'ok': ok, 'checks': checks}
    report_path = output_dir / 'cs5-live-report.json'
    report_path.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report, indent=2))
    return 0 if ok else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--describe', action='store_true', help='Verify source anchors without database or network')
    parser.add_argument('--mode', choices=['local', 'live'], help='Execution mode')
    parser.add_argument('--base-url', default='https://tst.relayhall.example.test', help='Target base URL for --mode live')
    parser.add_argument('--output-dir', type=Path, help='Directory for redacted CS-5 JSON report')
    parser.add_argument('--skip-cli-handoffs', action='store_true', help='In --mode local, skip re-running cliHandoffsLive.test.ts')
    args = parser.parse_args()

    if args.describe:
        ok, rows = verify_anchors(ROOT)
        print(json.dumps({'ok': ok, 'anchors': rows}, indent=2))
        return 0 if ok else 1

    if not args.mode:
        parser.error('Specify --describe or --mode {local,live}')

    out = (args.output_dir.resolve() if args.output_dir else Path(tempfile.mkdtemp(prefix='cs5-drill-')))
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')

    if args.mode == 'local':
        return run_local(ROOT, out, include_cli_handoffs=not args.skip_cli_handoffs)
    return run_live(args.base_url, out)


if __name__ == '__main__':
    raise SystemExit(main())
