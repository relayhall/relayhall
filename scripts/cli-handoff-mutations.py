#!/usr/bin/env python3
"""Mutation drill for the CLI step-up hand-off (owner ruling E560, design
sections 4-9, slice CS-2).

Each control below edits literal anchors in a disposable copy of the tree,
runs `backend/src/__tests__/cliHandoffsLive.test.ts` against a REAL disposable
PostgreSQL through the production /auth router, REST ingress and MCP endpoint,
and requires the suite to go red at EXACTLY the predeclared set of tests, for
an assertion (not a compile error, a timeout or a crashed fixture). No two
controls share a must-fail set.

The controls withdraw, one at a time, what the design binds (section 14 CS-2's
drill list first):
  - the requester flag check, the Agent refusal, the stored-session
    requirement, the deployment-hash refusal (the approve route's own password
    check), the body-hash compare, the route compare, the single-use UPDATE,
    the PKCE check, the live session re-resolve, the read under the approver;
  - and beside them: the Origin check on approve, the same-requester check at
    exchange, the requester-Account check on the page, the SSO arm policy, the
    hand-off binding of a step-up, the `via` mapping and the sweeper order.
The source tree is never edited: its bytes are fingerprinted before and after.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/cli-handoff-mutations.py --output-dir /tmp/cli-handoff-drill
  python3 scripts/cli-handoff-mutations.py --describe   # checks every anchor, no database
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
SUITE = 'src/__tests__/cliHandoffsLive.test.ts'
ROUTES = 'backend/src/routes/cliHandoffs.ts'
AUTH = 'backend/src/middleware/auth.ts'
STORE = 'backend/src/services/CliHandoffService.ts'
READS = 'backend/src/services/cliHandoffApproverReads.ts'
STEP_UP = 'backend/src/services/StepUpService.ts'
VIA = 'backend/src/utils/actingVia.ts'
AUDIT = 'backend/src/services/AuditService.ts'

# The tests, by title (assertionResults[].title), as the suite declares them.
S_AGENT = 'S an Agent credential is refused HANDOFF_REQUESTER_AGENT and the refusal is audited'
S_NOT_ENABLED = 'S a Connector credential its Account did not enable is refused HANDOFF_REQUESTER_NOT_ENABLED'
A_OTHER_ACCOUNT = "A another Account's session sees the one not-found, identical to an absent hand-off"
A_STORED_SESSION = 'A a break-glass JWT and a bearer are refused HANDOFF_STORED_SESSION_REQUIRED'
A_ORIGIN = 'A approve and deny refuse a foreign Origin and fail closed without a configured origin'
A_CONCEALED = 'A B2: a low-privilege approver on a root-only grant and an absent grant render and refuse byte-identically'
A_DEPLOYMENT_HASH = 'A the local administrator with its own password typing the deployment password is refused'
A_SSO = 'A the SSO arm: where SSO is offered a password is refused and an oidc step-up approves'
E_PKCE = 'E a wrong verifier or code is refused, never kills the hand-off, and the right pair still exchanges'
E_REQUESTER = 'E another credential cannot exchange (HANDOFF_REQUESTER_MISMATCH)'
X_ROUND_TRIP = ('X a grant revoke round trip: the act runs as her once and its audit row names transport cli, '
                'the hand-off and the requester')
X_REPLAY = 'X a used act session is refused exactly like an unauthenticated call'
X_OUTSIDE = 'X outside anchor: an act session on any other route is byte-identical to an unauthenticated call'
X_BODY = 'X a body other than the approved one is refused HANDOFF_BODY_MISMATCH and spends nothing'
X_SESSION = 'X an approver session revoked between approve and act refuses the act session'
X_STEP_UP_BINDING = 'X the hand-off step-up is spendable only inside its own act session, and an act session spends no other'
X_FINAL_BODY = 'X B4: the browser amendment is in finalBody and only finalBody passes the hash'
X_BULK = 'X bulk revoke: the page runs the dry run under her and the act binds the id set'
X_VIA = ('X via: an act session derives the requester kind, never session; the classification admits it as a '
         'login kind')
X_APPROVER_DISABLED = 'X an approver disabled between exchange and act refuses the act session like an unauthenticated call'
E_ORACLE = "E another Account's requester learns nothing from an id: a real approved hand-off and a random id answer alike"
T_TRANSPORT = 'T audit transport: a REST row reads api, an MCP-ingress row reads mcp, a system or out-of-request row stays NULL'
S_HELD = 'S a held requester Connector is refused USAGE_HOLD at start and exchange with the gate body; unheld it starts and exchanges'
W_SWEEP = "W the sweeper closes expired hand-offs and deletes a hand-off's step-up rows before the hand-off, never a live one"
# Slice CS-4: the relayhall CLI as a separate process, end to end.
C_LOOPBACK = ('C the CLI asks for grant remove, the browser approves and follows the loopback redirect, and the grant is '
              'revoked once as her')
C_TYPED_BACK = 'C the CLI with --no-browser takes the typed code and bulk-revokes exactly the set the page showed'

# (name, [(file, anchor, replacement), ...], the exact set of tests that must fail)
CONTROLS = [
    ('Budgets design 3.1 / C2: a held requester Connector still starts and exchanges (no hold read on the public mount)', [
        (ROUTES, "  const held = door === 'status' ? null : await heldRequesterHolds(principal.id);",
         "  const held = door !== 'never' ? null : await heldRequesterHolds(principal.id);"),
    ], [S_HELD]),
    ('section 4.2 / C15: the requester flag is not checked', [
        (ROUTES, '  if (!isConnector || !flag?.cli_handoff_requester_at) {',
         "  if (!isConnector || (!flag?.cli_handoff_requester_at && principal.id === 'never')) {"),
    ], {S_NOT_ENABLED}),
    ('section 4.2: an Agent credential is not refused by name', [
        (ROUTES, "  if (principal.kind === 'agent') {", "  if (principal.kind === 'agent' && principal.id === 'never') {"),
    ], {S_AGENT}),
    ('section 4.2 / C16: a cookie mixed with a bearer header still approves (no stored-session-only door)', [
        (ROUTES, '  if (req.headers.authorization !== undefined || !token) {', '  if (!token) {'),
    ], {A_STORED_SESSION}),
    ('section 4.5 / R2-B1: the approve route falls back to the deployment hash for the local administrator', [
        (ROUTES, '        const verified = await accountPasswordService.verify(p.handle, input.password);',
         '        const verified = (await accountPasswordService.verify(p.handle, input.password))\n'
         "          ?? (p.handle === process.env.RELAYHALL_LOCAL_ADMIN_HANDLE && process.env.DASHBOARD_PASSWORD_HASH\n"
         "            && require('bcrypt').compareSync(String(input.password), process.env.DASHBOARD_PASSWORD_HASH)\n"
         '            ? ({ principal: p } as any) : undefined);'),
    ], {A_DEPLOYMENT_HASH}),
    ('section 4.4 item 4: the act body is not compared with the approved body', [
        (AUTH, "    if (!equalHex(digest, row.body_sha256)) return { kind: 'body-mismatch' };",
         "    if (digest === 'never' && !equalHex(digest, row.body_sha256)) return { kind: 'body-mismatch' };"),
    ], {X_BODY, X_FINAL_BODY}),
    ('section 4.4 item 3: the act route is not compared (method only)', [
        (AUTH, '    if (req.method !== row.method || hasQuery || normalizeHandoffPath(mountedPath) !== row.route) return unauthenticated;',
         "    if (req.method !== row.method || hasQuery || (normalizeHandoffPath(mountedPath) !== row.route && row.route === 'never')) return unauthenticated;"),
    ], {X_OUTSIDE}),
    ('section 7.3: the act session is not marked used (no single-use UPDATE)', [
        (STORE, "      `UPDATE cli_handoffs SET state = 'used', used_at = NOW()",
         "      `UPDATE cli_handoffs SET exchanged_at = exchanged_at"),
    ], {X_REPLAY, X_ROUND_TRIP, X_BODY, X_FINAL_BODY, X_OUTSIDE, C_LOOPBACK, C_TYPED_BACK}),
    ('section 4.4 item 6: the exchange does not check the PKCE verifier', [
        (STORE, '    if (!codeOk || !pkceOk) throw refused();', "    if (!codeOk || (!pkceOk && row.id === 'never')) throw refused();"),
    ], {E_PKCE}),
    ('section 4.4 item 7: the approver session is not re-resolved live at act time', [
        (AUTH, '  const session = row.approver_session_id ? await loginSessionService.resolveById(row.approver_session_id) : undefined;',
         '  const session = row.approver_session_id\n'
         '    ? { sessionId: String(row.approver_session_id), principalId: approver.id, roleSnapshot: null } : undefined;'),
    ], {X_SESSION}),
    ('section 4.2 / B2: the grant target is not read under the approver', [
        (READS, "      const answer = await readAsApprover(sessionToken, 'POST', '/grants/bulk-revoke', { ids, dryRun: true });",
         "      const answer = { status: 200, body: { results: ids.map((id) => ({ id, verdict: 'redundant' })) } } as ReadAnswer;\n"
         '      void readAsApprover;'),
    ], {A_CONCEALED, X_BULK}),
    ('section 9.1: approve does not check the Origin', [
        (ROUTES, "cliHandoffsRouter.post('/:id/approve', requireHandoffOrigin, async",
         "cliHandoffsRouter.post('/:id/approve', async"),
    ], {A_ORIGIN}),
    ('section 4.4 item 6: the exchange does not require the starting credential', [
        (STORE, "    if (row.requested_by_credential_id !== input.credentialId) {\n"
                "      throw new CliHandoffError(403, 'HANDOFF_REQUESTER_MISMATCH', 'Exchange with the credential that started the hand-off');",
         "    if (row.requested_by_credential_id !== input.credentialId && input.credentialId === 'never') {\n"
         "      throw new CliHandoffError(403, 'HANDOFF_REQUESTER_MISMATCH', 'Exchange with the credential that started the hand-off');"),
    ], {E_REQUESTER}),
    ("section 4.2: any signed-in Account sees and decides another Account's hand-off", [
        (ROUTES, '  if (!row || row.requester_account_id !== p.id || p.kind', '  if (!row || p.kind'),
    ], {A_OTHER_ACCOUNT}),
    ('section 4.5 / C16: the SSO arm is not required where the Account has one', [
        (ROUTES, "      if (methods.includes('sso')) {", "      if (methods.includes('sso') && p.id === 'never') {"),
    ], {A_SSO}),
    ('section 4.4 item 5: a step-up is consumed without regard to its hand-off', [
        (STEP_UP, '          AND handoff_id IS NOT DISTINCT FROM $5::uuid', '          AND ($5::uuid IS NULL OR TRUE)'),
    ], {X_STEP_UP_BINDING}),
    ('section 7.3 / B5: an act session derives via = session', [
        (VIA, "      return input.requesterKind === 'agent' ? 'agent' : 'connector';", "      return 'session';"),
    ], {X_VIA}),
    ("section 7.1: the sweeper never deletes a hand-off's step-up rows first", [
        (STORE, '          `DELETE FROM step_up_tokens\n            WHERE handoff_id = ANY($1::uuid[])',
         '          `SELECT 1 FROM step_up_tokens\n            WHERE handoff_id = ANY($1::uuid[])'),
    ], {W_SWEEP}),
    ('section 7.3: the act session does not re-check that the approver is active', [
        (AUTH, "  if (!approver || approver.status !== 'active' || approver.kind !== 'human' || approver.legacyIdentity) return unauthenticated;",
         "  if (!approver || approver.kind !== 'human' || approver.legacyIdentity) return unauthenticated;"),
    ], {X_APPROVER_DISABLED}),
    ('section 4.4 item 6 / N9: the exchange names a requester mismatch before the code and the verifier (an id oracle)', [
        (STORE, "    if (!row || row.state !== 'approved' || !row.live) throw refused();\n    const codeOk",
         "    if (!row || row.state !== 'approved' || !row.live) throw refused();\n"
         "    if (row.requested_by_credential_id !== input.credentialId) throw new CliHandoffError(403, 'HANDOFF_REQUESTER_MISMATCH', 'mismatch');\n"
         "    const codeOk"),
    ], {E_ORACLE}),
    ('section 8: the audit ledger ignores the ingress transport', [
        (AUDIT, "  const ingress = write.actor.authMethod === 'system' ? undefined : currentIngressTransport();",
         "  const ingress = write.actor.authMethod === 'system' || currentIngressTransport() ? undefined : undefined;"),
    ], {T_TRANSPORT}),
]

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')


def once(text, anchor, replacement):
    count = text.count(anchor)
    if count != 1:
        raise SystemExit(f'anchor matched {count} times, expected 1: {anchor[:100]!r}')
    return text.replace(anchor, replacement, 1)


def fingerprints(tree):
    found = {}
    for path in tree.rglob('*'):
        relative = path.relative_to(tree)
        if path.is_file() and not any(part in IGNORED for part in relative.parts) and not path.name.endswith('.log'):
            found[str(relative)] = hashlib.sha256(path.read_bytes()).hexdigest()
    return found


def require_disposable_database():
    url = urlparse(os.environ.get('RELAYHALL_TEST_DB_URL', ''))
    name = unquote(url.path.lstrip('/'))
    local = url.hostname in ('127.0.0.1', 'localhost', '::1') and re.search('test|contract|fixture', name)
    ci = os.environ.get('CI') == 'true' and url.hostname == 'postgres' and name == 'relayhall_ci'
    if url.scheme not in ('postgres', 'postgresql') or name in ('relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod') \
            or not (local or ci):
        raise SystemExit('RELAYHALL_TEST_DB_URL must name a disposable local test database')


def run_suite(copy, out, label):
    report = out / f'{label}.json'
    command = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
               '--runTestsByPath', SUITE, '--json', f'--outputFile={report}']
    with (out / f'{label}.log').open('w') as log:
        code = subprocess.run(command, cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=1200).returncode
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [a for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = ' '.join(str(f.get('message', '')) for f in result.get('testResults', []))
    return code, tests, re.sub(r'\x1b\[[0-9;]*m', '', suite_messages)


def apply(copy, edits):
    """Apply every edit of one control; return the originals to restore."""
    originals = {}
    for path, anchor, replacement in edits:
        target = copy / path
        text = target.read_text()
        originals.setdefault(path, text)
        target.write_text(once(text, anchor, replacement))
    return originals


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--only', type=int, action='append', help='run only the control with this 1-based index')
    parser.add_argument('--observe', action='store_true', help='record every control and continue past a miss (never a gate)')
    args = parser.parse_args()

    for _, edits, _ in CONTROLS:
        texts = {}
        for path, anchor, replacement in edits:
            texts[path] = once(texts.get(path, (ROOT / path).read_text()), anchor, replacement)
    sets = [frozenset(c[2]) for c in CONTROLS]
    if len(set(sets)) != len(sets) or any(not s for s in sets):
        raise SystemExit('every control must declare a non-empty must-fail set that no other control shares')
    if args.describe:
        print(json.dumps([{'control': c[0], 'files': sorted({e[0] for e in c[1]}), 'mustFail': sorted(c[2])}
                          for c in CONTROLS], indent=2))
        return

    require_disposable_database()
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='cli-handoff-drill-'))
    receipts = []
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        code, tests, _ = run_suite(copy, out, 'baseline')
        titles = [t['title'] for t in tests]
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        if len(set(titles)) != len(titles):
            raise SystemExit('two tests share a title, so a declared title would not name one test')
        for _, _, must_fail in CONTROLS:
            if not set(must_fail) <= set(titles):
                raise SystemExit(f'a declared test is absent from the suite: {sorted(set(must_fail) - set(titles))}')

        for index, (name, edits, must_fail) in enumerate(CONTROLS, start=1):
            if args.only and index not in args.only:
                continue
            originals = apply(copy, edits)
            try:
                code, tests, suite_messages = run_suite(copy, out, f'control-{index}')
            finally:
                for path, text in originals.items():
                    (copy / path).write_text(text)
            failed = {t['title'] for t in tests if t['status'] == 'failed'}
            messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(
                m for t in tests if t['status'] == 'failed' for m in t.get('failureMessages', [])))
            semantic = code != 0 and [t['title'] for t in tests] == titles and failed == set(must_fail) \
                and all('expect(' in '\n'.join(t.get('failureMessages', [])) for t in tests if t['status'] == 'failed') \
                and not re.search(r'TS\d{4}|SyntaxError|Test suite failed to run|Exceeded timeout|ECONNREFUSED',
                                  messages + suite_messages)
            receipts.append({'control': name, 'files': sorted({e[0] for e in edits}), 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': semantic})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if semantic else 'MISS'} {name} -> {sorted(failed)}", flush=True)
            if not semantic and not args.observe:
                raise SystemExit(f'control did not fail at its declared assertions: {name}')
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        after = fingerprints(ROOT)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == after, 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    reds = sum(1 for r in receipts if r['red'])
    if args.observe:
        print(f'observe: {reds} of {len(receipts)} controls red at their declared assertions; source unchanged')
        return
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
