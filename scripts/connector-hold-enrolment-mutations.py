#!/usr/bin/env python3
"""Mutation drill for the per-Account hold Connector and its reads (owner ruling
E492; the Budgets design, sections 3.2 and 3.3; slice H2).

Each control edits ONE literal anchor in a DISPOSABLE COPY of the tree, runs
the two suites of the slice (the live suite
src/__tests__/connectorHoldEnrolmentLive.test.ts against a REAL disposable
PostgreSQL through the production routers, real sockets and the in-process MCP
ingress, plus the holds:write scope census), and requires them to go red at
EXACTLY the predeclared set of tests, by an assertion (never a compile error, a
suite that failed to run, or a jest timeout). The controls withdraw, one at a
time, the guards the design names and the ones the slice adds beside them:

  - holds:write carried alone, never on an Agent (issuance and the mint seam),
    the hold Connector's scopes fixed and no Agent under it;
  - the holder check (exact credential scopes, a live enrolment) and the
    holder kind it sets with;
  - the hold Connector's exemption, at set and at the gate's read;
  - enrolment: the step-up, the viewer refusal, one live enrolment, the hold
    Connector kept out of My connections; leaving: the revocation and the
    holds it closes;
  - the reads: the one-Account narrowing of observations, rollups and the
    connector list, the holder's own release windows without the releaser id,
    the Account reads being session-only; the observation writer and its
    durationMinutes; the retention prune;
  - the scope census (holds:write acquiring a second family).

The source tree is never edited: its bytes are fingerprinted before and after.
The suites create their own principals with random handles, so the runs share
one database; nothing here creates, drops or restores a database.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/connector-hold-enrolment-mutations.py --output-dir /tmp/hold-enrolment-drill
  python3 scripts/connector-hold-enrolment-mutations.py --describe   # checks every anchor, no database
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
LIVE = 'src/__tests__/connectorHoldEnrolmentLive.test.ts'
CENSUS = 'src/__tests__/holdsWriteScopeSurface.test.ts'
SUITES = [LIVE, CENSUS]
POLICY = 'backend/src/services/PrincipalService.ts'
MINT = 'backend/src/services/AgentMintService.ts'
ENROLMENT = 'backend/src/services/ConnectorHoldEnrolmentService.ts'
HOLDS = 'backend/src/services/ConnectorHoldService.ts'
ROUTES = 'backend/src/routes/connectorHolds.ts'
OWN = 'backend/src/services/OwnConnectorsService.ts'
QUOTA = 'backend/src/services/UsageQuotaService.ts'
SCOPES = 'backend/src/utils/scopeMap.ts'
SOURCES = [POLICY, MINT, ENROLMENT, HOLDS, ROUTES, OWN, QUOTA, SCOPES, 'backend/src/utils/identityScopes.ts']

# Tests, by title (the live suite's start with "HE ").
MIGRATION = 'HE migration 173: replay-safe, the two tables and their CHECKs and indexes by name, no transaction control'
VOCAB = 'HE holds:write is ratified vocabulary, mintable, carried alone and never on an Agent'
FIXED = 'HE the hold Connector carries exactly holds:write and has no Agents, by any issuance path'
ENROL = 'HE enrolment: bearers and viewers refused, the step-up bound to (connector.hold.enrol, the Account), one live enrolment'
LEAVE = 'HE leaving revokes the credential and closes the holder holds budget-removed; the hold Connector stays known and hidden'
HOLDER = 'HE the holder sets and clears on its own Account only, as holder kind plugin, and the gate holds what it set'
EXEMPT = 'HE the hold Connector is exempt from holds: nobody holds it, and a stored row on it is never in force'
COMBINED = 'HE a holds:write credential that carries another scope (written past the policy) never acts as the holder'
REACH = 'HE the holder reaches no route outside its family, and never MCP'
STRAY = 'HE a holds:write credential without a live enrolment holds nothing and reads nothing'
DEMOTED = 'HE an Account demoted below a write role after enrolling: its hold Connector sets, clears and reads nothing'
OBS = 'HE observations: one row per window of an accepted reported snapshot, durationMinutes kept, re-posts add nothing; one Account only'
ROLLUP = 'HE rollups: tokens, requests and cost per connector per UTC hour, from stored envelopes, one Account only'
WINDOWS = 'HE release windows: the holder reads its own (no releaser id), the Account every window on its connectors'
BATCHED = 'HE the batched read: connectors (never the hold Connector), the holder holds, windows, observations and rollups in one answer'
RETENTION = 'HE retention: the prune removes observations past the retention and keeps the rest'
U_MINTABLE = 'is ratified and mintable'
U_CENSUS = 'is required by exactly the five hold Connector reads, GET only, and nothing else in the registry'
U_REACH = 'a credential carrying only holds:write reaches no route that requires another real scope'
U_AGENT = 'never reaches an Agent: excluded at the mint seam with its own code'
U_MCP = 'no MCP tool reaches the hold Connector family, enrolment or the Account reads (E553: one MCP hold read)'
ALL_TESTS = [MIGRATION, VOCAB, FIXED, ENROL, LEAVE, HOLDER, EXEMPT, COMBINED, REACH, STRAY, DEMOTED, OBS, ROLLUP, WINDOWS, BATCHED,
             RETENTION, U_MINTABLE, U_CENSUS, U_REACH, U_AGENT, U_MCP]

# (name, file, anchor, replacement, the exact set of tests that must fail).
# Replacements keep every local read, so each mutant compiles (noUnusedLocals).
CONTROLS = [
    ('holds:write may be carried beside another scope', POLICY,
     '    if (holdsWrite && new Set(input.scopes).size > 1) {',
     '    if (holdsWrite && new Set(input.scopes).size > 1 && input.scopes.length === 0) {',
     {VOCAB, FIXED}),
    ('an Agent credential may carry holds:write', POLICY,
     "    if (target.kind === 'agent' && holdsWrite) {",
     "    if (target.kind === 'agent' && holdsWrite && input.scopes.length === 0) {",
     {VOCAB}),
    ('the hold Connector may carry other scopes', POLICY,
     '    if (holdFlags.hold_connector === true && !(holdsWrite && new Set(input.scopes).size === 1)) {',
     "    if (holdFlags.hold_connector === 'never' && !(holdsWrite && new Set(input.scopes).size === 1)) {",
     {FIXED}),
    ('an Agent may be issued under the hold Connector', POLICY,
     '    if (holdFlags.under_hold_connector === true) {',
     "    if (holdFlags.under_hold_connector === 'never') {",
     {FIXED}),
    ('an Agent mint may carry holds:write', MINT,
     "  'knowledge-contents:read',\n  'holds:write',\n]);",
     "  'knowledge-contents:read',\n]);",
     {VOCAB, FIXED, U_AGENT}),  # the hold Connector mint request is then filed; issuance still refuses the Agent credential
    ('the holder check accepts a credential that carries more than holds:write', ENROLMENT,
     '    if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== HOLDS_WRITE_SCOPE) return null;',
     '    if (!Array.isArray(scopes) || !scopes.includes(HOLDS_WRITE_SCOPE)) return null;',
     {COMBINED}),
    ('MA: the holder check does not ask the chain walk for holds:write', ENROLMENT,
     '    if (!Array.isArray(input.effectiveScopes) || !input.effectiveScopes.includes(HOLDS_WRITE_SCOPE)) return null;',
     "    if (!Array.isArray(input.effectiveScopes) && input.authMethod === 'never') return null;",
     {DEMOTED}),
    ('the holder check accepts a left enrolment', ENROLMENT,
     'AND e.account_id = $3::uuid AND e.left_at IS NULL',
     'AND e.account_id = $3::uuid AND (e.left_at IS NULL OR e.left_at IS NOT NULL)',
     {STRAY}),
    ('the holder sets as the Account, not as the plugin holder', ROUTES,
     "        holder: { principalId: holder.connectorId, kind: 'plugin' }, holderAccountId: holder.accountId,",
     "        holder: { principalId: holder.connectorId, kind: 'account' }, holderAccountId: holder.accountId,",
     {HOLDER, WINDOWS}),
    ('a hold may be set on the hold Connector', HOLDS,
     '    if (reachable.some((r: any) => r.hold_connector === true)) {',
     "    if (reachable.some((r: any) => r.hold_connector === 'never')) {",
     {EXEMPT}),
    ('the gate finds a stored hold on the hold Connector in force', HOLDS,
     "const HOLD_CONNECTOR_EXEMPT = 'NOT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = h.connector_id)';",
     "const HOLD_CONNECTOR_EXEMPT = 'TRUE';",
     {EXEMPT}),
    ('enrolling burns no step-up (any token string passes)', ENROLMENT,
     '      const stepUp = await stepUpService.consume(client, {\n'
     '        token, principalId: input.accountId, action: HOLD_ENROL_STEP_UP_ACTION, targetId: input.accountId,\n'
     '      });',
     '      const stepUp = { tokenId: String(token), method: typeof stepUpService };',
     {ENROL}),
    ('a viewer session enrols', ROUTES,
     "    if (act === 'enrol' && !(req.scopes ?? []).some((scope) => scope === 'holds:write' || scope === 'root')) {",
     "    if (act === 'enrol' && !(req.scopes ?? []).some((scope) => scope === 'holds:write' || scope === 'root') && req.method === 'NONE') {",
     {ENROL}),
    ('a second live enrolment is not refused by name', ENROLMENT,
     # RF-1: the one live-enrolment check (assertNoLiveEnrolment) the direct door and the approval share.
     '    if (existing.rows.length > 0) {',
     '    if (existing.rows.length > 99) {',
     {ENROL}),
    ('My connections lists the hold Connector', OWN,
     '          AND NOT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = p.id)',
     '          AND TRUE',
     {ENROL, LEAVE}),
    ('leaving keeps the holds the holder opened', ENROLMENT,
     # RF-1: the leave's own core (leaveWithin) is shared with the connector.hold_enrolment approval.
     '    const closedHolds = await connectorHoldService.closeHolderHolds(client, String(row.connector_id));',
     "    const closedHolds: string[] = typeof connectorHoldService === 'object' ? [] : [];",
     {LEAVE}),
    ('leaving keeps the credential', ENROLMENT,
     "      if (await principalService.revokeCredentialById(String(credential.id), 'left Budgets (connector hold enrolment)', input.actor, client)) {",
     "      if (credential.id === 'never' && await principalService.revokeCredentialById(String(credential.id), 'left Budgets (connector hold enrolment)', input.actor, client)) {",
     {LEAVE}),
    ('the connector list carries the hold Connector', ENROLMENT,
     '          AND NOT EXISTS (SELECT 1 FROM connector_hold_enrolments e WHERE e.connector_id = c.id)\n        ORDER BY c.handle',
     '          AND TRUE\n        ORDER BY c.handle',
     {BATCHED}),
    ('the observations are not narrowed to one Account', ENROLMENT,
     "    const clauses = ['o.account_id = $1::uuid', activeConnectorAccountSql('o.connector_id', '$1::uuid'),",
     "    const clauses = ['$1::uuid IS NOT NULL', typeof activeConnectorAccountSql === 'function' ? 'TRUE' : 'TRUE',",
     {OBS}),
    ('the rollups are read estate-wide', ENROLMENT,
     "{ kind: 'account', accountId: viewer.accountId }, {",
     "(viewer.accountId ? { kind: 'root' as const } : { kind: 'root' as const }), {",
     {ROLLUP}),
    ('the holder reads every release window of its Account', ENROLMENT,
     '    if (viewer.holderConnectorId) { params.push(viewer.holderConnectorId);',
     "    if (viewer.holderConnectorId === 'never') { params.push(viewer.holderConnectorId);",
     {WINDOWS}),
    ('the holder reads the releaser id', ENROLMENT,
     '      releasedBy: viewer.holderConnectorId ? null : (r.released_by ?? null),',
     '      releasedBy: (r.released_by ?? null),',
     {WINDOWS}),
    ('a bearer reads the Account history', ROUTES,
     "    if (!humanSession(req)) {\n      await refuse(req, res, 'connector.hold.read', 403, 'SESSION_ONLY'",
     "    if (!humanSession(req) && req.method === 'NONE') {\n      await refuse(req, res, 'connector.hold.read', 403, 'SESSION_ONLY'",
     {OBS}),
    ('an accepted snapshot keeps no observations', QUOTA,
     "        if (snapshot.status === 'reported') {",
     "        if (snapshot.status === 'reported' && snapshot.windows.length === 0) {",
     {OBS}),
    ('the observation drops durationMinutes', QUOTA,
     'window.unit, window.durationMinutes ?? null, window.resetsAt ?? null',
     'window.unit, null, window.resetsAt ?? null',
     {OBS}),
    ('a read may span past the retention', ENROLMENT,
     '  if (to - from > maxDays * 86_400_000) {',
     '  if (to - from > maxDays * 86_400_000 * 1000) {',
     {OBS}),
    ('the prune keeps twice the retention', ENROLMENT,
     'WHERE observed_at < now() - make_interval(days => $1::int) LIMIT 50000)',
     'WHERE observed_at < now() - make_interval(days => $1::int * 2) LIMIT 50000)',
     {RETENTION}),
    ('holds:write is offered on the delegable menu', 'backend/src/utils/identityScopes.ts',
     "  return MINTABLE_SCOPES.filter((scope) => scope !== ROOT_SCOPE && scope !== ENROLMENT_ONLY_SCOPE && held.includes(scope));",
     "  return MINTABLE_SCOPES.filter((scope) => scope !== ROOT_SCOPE && (scope !== ENROLMENT_ONLY_SCOPE || held.length > 0) && held.includes(scope));",
     {U_MINTABLE}),
    ('holds:write acquires a second route family', SCOPES,
     "  { pattern: /^\\/connector-holds\\/enrolment$/, methods: ['GET'], scope: 'services:read' },",
     "  { pattern: /^\\/connector-holds\\/enrolment$/, methods: ['GET'], scope: 'holds:write' },",
     {U_CENSUS}),
]

# A failure that is not an assertion proves nothing about the guard.
NOT_AN_ASSERTION = re.compile(r'Exceeded timeout of|error TS\d+|Test suite failed to run|Cannot find module')


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fingerprint() -> dict:
    return {str(p.relative_to(ROOT)): sha(p) for p in (ROOT / 'backend/src').rglob('*') if p.is_file()}


def check_anchors(base: Path) -> None:
    for name, rel, old, new, expected in CONTROLS:
        text = (base / rel).read_text(encoding='utf-8')
        if text.count(old) != 1:
            raise RuntimeError(f'anchor for {name!r} occurs {text.count(old)} times in {rel}')
        if old == new:
            raise RuntimeError(f'control {name!r} changes nothing')
        unknown = expected - set(ALL_TESTS)
        if unknown or not expected:
            raise RuntimeError(f'control {name!r} names tests the suites do not have: {sorted(unknown)}')
    sources = ''.join((base / 'backend' / suite).read_text(encoding='utf-8') for suite in SUITES)
    titles = [title for _q, title in re.findall(r"^\s*test\((['\"])(.*?)\1, (?:async )?\(\) =>", sources, flags=re.M)]
    if sorted(titles) != sorted(ALL_TESTS):
        raise RuntimeError(f'the suite titles and the drill disagree: {sorted(set(titles) ^ set(ALL_TESTS))}')


def disposable(raw: str) -> None:
    url = urlparse(raw)
    name = unquote(url.path.lstrip('/'))
    local = url.hostname in ('127.0.0.1', 'localhost', '::1') and re.search(r'test|contract|fixture', name)
    ci = os.environ.get('CI') == 'true' and url.hostname == 'postgres' and name == 'relayhall_ci'
    if url.scheme not in ('postgres', 'postgresql') or name in ('relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod') \
            or not (local or ci):
        raise RuntimeError('Refusing a non-disposable database target')


def run_suite(copy: Path, out: Path, label: str, env: dict) -> dict:
    report = out / f'{label}.json'
    cmd = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
           '--runTestsByPath', *SUITES, f'--cacheDirectory={out / "jest-cache"}', '--json', f'--outputFile={report}']
    with (out / f'{label}.log').open('w', encoding='utf-8') as log:
        subprocess.run(cmd, cwd=copy / 'backend', env=env, stdout=log, stderr=subprocess.STDOUT, check=False)
    return json.loads(report.read_text(encoding='utf-8'))


def outcomes(data: dict) -> dict:
    # A suite that failed to run (a mutant that does not compile) proves nothing: refuse it by name.
    if data.get('numRuntimeErrorTestSuites', 0) or not data.get('numTotalTests'):
        messages = ' '.join(r.get('message', '') for r in data.get('testResults', []))[:400]
        raise RuntimeError(f'a suite did not run: {messages}')
    found = {}
    for result in data.get('testResults', []):
        for case in result.get('assertionResults', []):
            found[case['title']] = (case['status'], ' '.join(case.get('failureMessages') or []))
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir')
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()
    check_anchors(ROOT)
    if args.describe:
        for name, rel, _old, _new, expected in CONTROLS:
            print(f'{name}  [{rel}]  -> {len(expected)} test(s)')
        print(f'{len(CONTROLS)} controls, every anchor found exactly once')
        return 0
    if not args.output_dir:
        parser.error('--output-dir is required unless --describe')
    raw = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    disposable(raw)
    out = Path(args.output_dir).resolve()
    out.mkdir(mode=0o700, parents=True, exist_ok=False)
    before = fingerprint()
    copy = out / 'private-copy'
    copy.mkdir()
    tracked = subprocess.check_output(['git', 'ls-files', '-z'], cwd=ROOT).decode().split('\0')
    for rel in filter(None, tracked):
        source = ROOT / rel
        if source.is_file():
            (copy / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, copy / rel)
    # The working tree's own edits to the files the drill reads (a lane runs it before committing).
    for rel in SOURCES + ['backend/' + suite for suite in SUITES]:
        (copy / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / rel, copy / rel)
    (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
    check_anchors(copy)
    env = {k: v for k, v in os.environ.items() if not k.startswith(('DB_', 'PG')) and k != 'DATABASE_URL'}
    env.update(RELAYHALL_TEST_DB_URL=raw, NODE_ENV='test')
    receipts = []
    try:
        baseline = outcomes(run_suite(copy, out, 'baseline', env))
        green = sorted(t for t, (status, _m) in baseline.items() if status == 'passed')
        if green != sorted(ALL_TESTS):
            raise RuntimeError(f'baseline is not green: {sorted(set(ALL_TESTS) - set(green))}')
        for index, (name, rel, old, new, expected) in enumerate(CONTROLS, start=1):
            path = copy / rel
            original = path.read_bytes()
            path.write_bytes(original.decode('utf-8').replace(old, new, 1).encode('utf-8'))
            try:
                found = outcomes(run_suite(copy, out, f'control-{index:02d}', env))
            finally:
                path.write_bytes(original)
            failed = {t for t, (status, _m) in found.items() if status == 'failed'}
            passed = {t for t, (status, _m) in found.items() if status == 'passed'}
            bad = [t for t in failed if NOT_AN_ASSERTION.search(found[t][1])]
            exact = failed == expected and passed == set(ALL_TESTS) - expected and not bad
            receipts.append({'control': name, 'file': rel, 'expected': sorted(expected), 'failed': sorted(failed),
                             'notAnAssertion': sorted(bad), 'exact': exact})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2), encoding='utf-8')
            print(('EXACT ' if exact else 'MISMATCH ') + name, flush=True)
            if not exact and os.environ.get('CONNECTOR_HOLD_ENROLMENT_DRILL_DISCOVER') != '1':
                raise RuntimeError(f'control {name!r}: expected {sorted(expected)}, failed {sorted(failed)}, '
                                   f'not an assertion {sorted(bad)}')
        if not all(receipt['exact'] for receipt in receipts):
            raise RuntimeError('one or more controls were not exact (see receipts.json)')
        restored = outcomes(run_suite(copy, out, 'restored', env))
        if sorted(t for t, (s, _m) in restored.items() if s == 'passed') != sorted(ALL_TESTS):
            raise RuntimeError('the restored copy is not green')
    finally:
        shutil.rmtree(copy, ignore_errors=True)
    if fingerprint() != before:
        raise RuntimeError('the source tree changed during the drill')
    (out / 'receipt.json').write_text(json.dumps({
        'status': 'PASS', 'controls': receipts, 'baseline': len(ALL_TESTS), 'restored': len(ALL_TESTS),
        'sourceUnchanged': True, 'scriptSha256': sha(Path(__file__)),
    }, indent=2), encoding='utf-8')
    print(f'PASS: {len(ALL_TESTS)} baseline/restored and {len(CONTROLS)} exact live controls; source unchanged')
    return 0


if __name__ == '__main__':
    sys.exit(main())
