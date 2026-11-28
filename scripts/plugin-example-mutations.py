#!/usr/bin/env python3
"""Mutation drill for the reference example plugin (card bedf50cc, slice 4).

The example plugin (docs/example-plugin) proves the plugin host contract v1 as
written. Its live suite drives the SHIPPED plugin.json and server.js through
the production routers, the host proxy and the backend effective read over a
REAL disposable PostgreSQL:

  backend/src/__tests__/pluginExampleLive.test.ts
  backend/src/__tests__/pluginUiRouteShells.test.ts  (no database: a UI route
      at or under a dashboard shell is refused at load, control K)

Each control below withdraws ONE guard in a disposable copy of the tree,
either in the core (the proxy, the loader, the credential lookup, the backend
effective read) or in the example plugin itself (its assertion check, its
per-Account scoping, its capability check, its store), and must redden exactly
its declared tests. The guards are grouped by the contract clause they keep:
no board credential reaches the plugin (N), another Account's request is
refused (A), another plugin's request is refused (P), the view default never
writes (V), a revoked grant is refused (R), a disabled plugin is refused (D),
removal keeps data (X) and a UI route never claims a dashboard shell (K).

Each run gets one of three verdicts:
  RED           every test ran, and exactly the declared tests failed, each at
                an expect().
  MISS          every test ran to an assertion, and the failed set is not the
                declared set (none failed, or others did).
  INCONCLUSIVE  the suite did not reach the declared assertions (a timeout, a
                compile error, a suite that did not load, an unreachable
                database, a test that failed by a thrown error). No verdict on
                the control; the drill still fails (exit status 3).
A failure is at an assertion when its message carries `expect(`. Every control
declares a different set, so no two can be satisfied by one assertion. The
source tree is never edited: its bytes are fingerprinted before and after.

The backend dependencies must be installed (`npm ci` in backend/); the copy
links backend/node_modules.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/plugin-example-mutations.py --output-dir /tmp/plugin-example-drill
  python3 scripts/plugin-example-mutations.py --describe   # checks every anchor, no database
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
SUITES = [
    'src/__tests__/pluginExampleLive.test.ts',
    'src/__tests__/pluginUiRouteShells.test.ts',
]
PROXY = 'backend/src/middleware/pluginProxy.ts'
LOADER = 'backend/src/services/PluginLoader.ts'
HOST = 'backend/src/routes/pluginHost.ts'
ASSERTION = 'backend/src/services/PluginAssertion.ts'
PRINCIPALS = 'backend/src/services/PrincipalService.ts'
ACCEPTANCE = 'backend/src/utils/credentialAcceptance.ts'
DELEGATION = 'backend/src/services/DelegationService.ts'
EXAMPLE = 'docs/example-plugin/server.js'

L2 = '(L) the example loads as a current-contract plugin L2 the plugin answers /health without an assertion and refuses every other path without one'
N = '(N) no board credential reaches the plugin '
N1 = N + 'N1 a login session cookie and an rh_ bearer never reach the plugin; it sees only the core-signed assertion for the Account'
N2 = N + 'N2 a client-supplied X-RelayHall-Assertion is dropped: a validly signed one naming another Account never reaches the plugin'
A = "(A) another Account's request is refused "
A1 = A + "A1 one Account never reads another's notes, listed or by id; the plugin's store keeps each under its own Account"
A2 = A + 'A2 an owner named in the request body is ignored: the note belongs to the Account of the assertion'
A3 = A + "A3 a Connector acts for its Account: the note is the Account's and records the Connector as the actor"
A4 = A + 'A4 an assertion naming another Account that the core never issued is refused by the core settings read'
P = "(P) another plugin's request is refused "
P1 = P + "P1 an assertion the core signed for another plugin is refused by the example and by the example's settings read"
P2 = P + "P2 a token signed with the example's own key for another audience is refused by the example"
P3 = P + "P3 a token for the example signed with another installation's key is refused by the example"
P4 = P + 'P4 two installations naming one assertion key are both refused at load; the example alone loads'
V = '(V) the deployment view default never writes '
V1 = V + 'V1 an Account holding only the default reads but cannot write: the core refuses the write and the plugin never sees it'
V2 = V + "V2 a view assertion never writes at the plugin: replayed straight to the plugin's write path it is refused"
R = '(R) a revoked grant is refused '
R1 = R + 'R1 a revoked credential is refused on its next request and the plugin is not reached'
R2 = R + 'R2 a write scope withdrawn from a credential is refused on its next write; its reads continue'
R3 = R + 'R3 an Account grant removed from the installation file is refused after the reload, and its earlier assertion no longer reads settings'
D = '(D) a disabled plugin is refused '
D1 = D + "D1 an administrator's disabled state hides it from every site, the plugin is not reached, and restoring it restores the notes"
D2 = D + 'D2 an installation marked enabled: false serves no proxy route and no registry entry'
K = 'PluginLoader.validateManifest refuses a shell route '
K1 = K + 'a /skills UI route is a shell claim, a segment prefix'
K2 = K + 'a plugin declaring a /skills route is refused at load with the same error as /admin'
X1 = "(X) removing the plugin keeps its data X1 removal withdraws every route and keeps the core's rows and the plugin's own data; re-adding it restores both"

# (name, file, anchor, replacement, the exact set of tests that must fail). A
# guard the core enforces at more than one place is withdrawn at each: its entry names
# a list of (file, anchor, replacement) edits in the file position instead.
CONTROLS = [
    # (N) no board credential reaches the plugin
    ('N the proxy forwards the cookie and the Authorization header upstream', PROXY,
     "const FORWARDED_REQUEST_HEADERS = new Set([\n  'accept',\n",
     "const FORWARDED_REQUEST_HEADERS = new Set([\n  'cookie',\n  'authorization',\n  'accept',\n",
     {N1}),
    ("N the proxy forwards the client's X-RelayHall-Assertion instead of its own", PROXY,
     "    if (assertion) upstreamHeaders['x-relayhall-assertion'] = assertion;\n",
     "    if (assertion) upstreamHeaders['x-relayhall-assertion'] = typeof req.headers['x-relayhall-assertion'] === 'string'"
     " ? req.headers['x-relayhall-assertion'] : assertion;\n",
     {N2}),
    ('N the example accepts a request without a valid assertion', EXAMPLE,
     '  const caller = verifyAssertion(assertion);\n',
     "  const caller = verifyAssertion(assertion) || { account: '00000000-0000-4000-8000-000000000000',"
     " actor: '00000000-0000-4000-8000-000000000000', capability: 'view' };\n",
     {L2, P1, P2, P3}),
    # (A) another Account's request is refused
    ('A the assertion names the acting principal as its Account', PROXY,
     'signPluginAssertion(plugin!.config,route.pluginName,account!,(req as AuthRequest).principal!.id,',
     'signPluginAssertion(plugin!.config,route.pluginName,(req as AuthRequest).principal!.id,(req as AuthRequest).principal!.id,',
     {N1, A3}),
    ("A the example reads one note without scoping it to the assertion's Account", EXAMPLE,
     '    const note = notesOf(caller.account).find((candidate) => candidate.id === one[1]);\n',
     '    const note = Object.values(store.accounts).flat().find((candidate) => candidate.id === one[1]);\n',
     {A1}),
    ('A the example stores a note under an owner named in the body', EXAMPLE,
     '    store.accounts[caller.account] = [...notesOf(caller.account), note];\n',
     "    const owner = body && typeof body.sub === 'string' ? body.sub : caller.account;\n"
     '    store.accounts[owner] = [...notesOf(owner), note];\n',
     {A2}),
    ('A the core effective read admits a jti it never issued', ASSERTION,
     '  if (!issuedEntry || issuedEntry.plugin !== pluginName || issuedEntry.sub !== sub || issuedEntry.capability !== capability) return null;\n',
     '  if (false && !issuedEntry) return null;\n',
     {A4}),
    # (P) another plugin's request is refused
    ('P the example no longer checks the audience', EXAMPLE,
     '  if (claims.aud !== PLUGIN_NAME) return null;\n',
     '',
     {P2}),
    ('P the example no longer checks the signature', EXAMPLE,
     '  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;\n',
     '',
     {P3}),
    ('P two installations may share one assertion key', LOADER,
     '      refused.set(name, pluginAssertionKeyShared());\n',
     "      if (name === '') refused.set(name, pluginAssertionKeyShared());\n",
     {P4}),
    # (V) the view default never writes
    ('V the proxy admits a write on the view default', PROXY,
     '          ? pluginAccountHasExplicitGrant(plugin!.config,account,capability,entries)\n',
     "          ? (pluginAccountHasExplicitGrant(plugin!.config,account,capability,entries) || pluginAccountCan(plugin!.config,account,'view'))\n",
     {V1, R3}),
    ('V the example writes on a view assertion', EXAMPLE,
     "    if (caller.capability !== WRITE_CAPABILITY) { send(res, 403, { code: 'CAPABILITY_REQUIRED' }); return; }\n",
     '',
     {V2}),
    # (R) a revoked grant is refused
    # Revocation is enforced three times (the credential lookup, the shared
    # acceptance predicate and the delegation chain's live-credential count),
    # so this control withdraws all three, or it measures nothing.
    ('R a revoked credential still authenticates', [
        (PRINCIPALS,
         "          WHERE c.key_id = $1 AND c.revoked_at IS NULL AND c.credential_type = 'api_key'`,\n",
         "          WHERE c.key_id = $1 AND c.credential_type = 'api_key'`,\n"),
        (ACCEPTANCE,
         "  if (instant(input.revokedAt) !== null) return { ok: false, denial: 'CREDENTIAL_REVOKED' };\n",
         ''),
        (DELEGATION,
         '            AND c.revoked_at IS NULL\n',
         ''),
    ], None, None, {R1}),
    ('R the proxy no longer checks the write scope', PROXY,
     "      if (!scopes.includes('root') && !scopes.includes(scope)) {\n",
     "      if (false && !scopes.includes('root') && !scopes.includes(scope)) {\n",
     {R2}),
    ("R the core effective read no longer re-checks the assertion's capability against the file", HOST,
     '    if (!pluginAccountCan(plugin.config, sub, capability, await pluginAccessEntriesFor(plugin.config, sub, capability))) { sendPluginNotFound(res); return; }\n',
     '    if (!pluginAccountCan(plugin.config, sub, capability, await pluginAccessEntriesFor(plugin.config, sub, capability)) && false) { sendPluginNotFound(res); return; }\n',
     {R3}),
    # (D) a disabled plugin is refused
    ('D the proxy no longer ANDs availability', PROXY,
     '        if (!(await pluginAvailableTo(plugin, account))) {\n',
     '        if (false && !(await pluginAvailableTo(plugin, account))) {\n',
     {D1}),
    ('D the loader serves an installation marked enabled: false', LOADER,
     '    const enabledPlugins = pluginsConfig.plugins.filter(p => p.enabled);\n',
     '    const enabledPlugins = pluginsConfig.plugins.filter(p => p.enabled || true);\n',
     {D2}),
    # (X) removal keeps data
    ('X the example starts with an empty store instead of its saved data', EXAMPLE,
     'const store = loadStore();\n',
     'const store = { accounts: {} }; void loadStore;\n',
     {X1}),
    # (K) a UI route never claims a dashboard shell (SK-S2 follow-up, K11)
    ('K the loader no longer reserves /skills for the dashboard', LOADER,
     "export const PLUGIN_RESERVED_UI_SHELLS = ['/admin', '/settings', '/skills'] as const;\n",
     "export const PLUGIN_RESERVED_UI_SHELLS = ['/admin', '/settings'] as const;\n",
     {K1, K2}),
]


def edits_of(control):
    """The (file, anchor, replacement) edits of one control."""
    return control[1] if isinstance(control[1], list) else [(control[1], control[2], control[3])]

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')
NOT_MEASURED = (
    ('a hook or test outlived its budget', r'Exceeded timeout|Test timed out|Hook timed out'),
    ('the source did not compile', r'TS\d{4}'),
    ('a syntax error', r'SyntaxError'),
    ('the suite did not load', r'Test suite failed to run'),
    ('the database was unreachable', r'ECONNREFUSED'),
)
SUITE_RUN_TIMEOUT_SECONDS = 1200
INCONCLUSIVE_EXIT = 3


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


def run_suites(copy, out, label):
    report = out / f'{label}.json'
    timed_out = False
    with (out / f'{label}.log').open('w') as log:
        try:
            code = subprocess.run(
                ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
                 '--runTestsByPath', *SUITES, '--json', f'--outputFile={report}'],
                cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=SUITE_RUN_TIMEOUT_SECONDS).returncode
        except subprocess.TimeoutExpired:
            code, timed_out = None, True
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [dict(a, fullName=a['fullName'].strip())
             for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = re.sub(r'\x1b\[[0-9;]*m', '', ' '.join(str(f.get('message', '')) for f in result.get('testResults', [])))
    return code, tests, suite_messages, timed_out


def at_assertion(test):
    return 'expect(' in re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(test.get('failureMessages', [])))


def verdict(code, tests, names, must_fail, suite_messages, timed_out):
    failing = [t for t in tests if t['status'] == 'failed']
    messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(m for t in failing for m in t.get('failureMessages', [])))
    if timed_out:
        return 'INCONCLUSIVE', f'the runner exceeded {SUITE_RUN_TIMEOUT_SECONDS} s'
    if not tests:
        return 'INCONCLUSIVE', 'no structured assertions: the suites wrote no JSON'
    if {t['fullName'] for t in tests} != names:
        return 'INCONCLUSIVE', 'the suites did not run the tests the baseline ran'
    for reason, pattern in NOT_MEASURED:
        if re.search(pattern, messages + suite_messages):
            return 'INCONCLUSIVE', reason
    thrown = [t for t in failing if not at_assertion(t)]
    if thrown:
        return 'INCONCLUSIVE', f'{len(thrown)} test(s) failed by a thrown error, not an assertion'
    failed = {t['fullName'] for t in failing}
    if code != 0 and failed == must_fail:
        return 'RED', 'exactly the declared tests failed, each at an assertion'
    if not failed:
        return 'MISS', 'no test failed'
    return 'MISS', f'{len(failed & must_fail)} of {len(must_fail)} declared and {len(failed - must_fail)} undeclared tests failed'


def inconclusive(what, reason):
    print(f'INCONCLUSIVE {what}: {reason}. The suites never reached their declared assertions, so this run is '
          f'no verdict; re-run the drill.', flush=True)
    raise SystemExit(INCONCLUSIVE_EXIT)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for control in CONTROLS:
        for path, anchor, replacement in edits_of(control):
            once((ROOT / path).read_text(encoding='utf-8'), anchor, replacement)
    sets = [frozenset(c[4]) for c in CONTROLS]
    if len(set(sets)) != len(sets):
        raise SystemExit('two controls declare the same set of tests')
    if args.describe:
        print(json.dumps([{'control': c[0], 'files': sorted({e[0] for e in edits_of(c)}), 'mustFail': sorted(c[4])} for c in CONTROLS], indent=2))
        return

    require_disposable_database()
    if not (ROOT / 'backend' / 'node_modules').is_dir():
        raise SystemExit('backend/node_modules is missing: run npm ci in backend/ first')
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='plugin-example-drill-'))
    receipts = []
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        code, tests, suite_messages, timed_out = run_suites(copy, out, 'baseline')
        names = {t['fullName'] for t in tests}
        state, reason = verdict(code, tests, names, set(), suite_messages, timed_out)
        if state == 'INCONCLUSIVE':
            inconclusive('baseline', reason)
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        for _, _, _, _, must_fail in CONTROLS:
            if not must_fail <= names:
                raise SystemExit(f'a declared test is absent from the suites: {sorted(must_fail - names)}')

        for index, control in enumerate(CONTROLS, start=1):
            name, must_fail = control[0], control[4]
            edits = edits_of(control)
            path = ', '.join(sorted({e[0] for e in edits}))
            originals = {p: (copy / p).read_text(encoding='utf-8') for p, _, _ in edits}
            mutated = dict(originals)
            for p, anchor, replacement in edits:
                mutated[p] = once(mutated[p], anchor, replacement)
            for p, text in mutated.items():
                (copy / p).write_text(text, encoding='utf-8')
            try:
                code, tests, suite_messages, timed_out = run_suites(copy, out, f'control-{index}')
            finally:
                for p, text in originals.items():
                    (copy / p).write_text(text, encoding='utf-8')
            restored = all(hashlib.sha256((copy / p).read_bytes()).hexdigest() == hashlib.sha256(text.encode('utf-8')).hexdigest()
                           for p, text in originals.items())
            failed = {t['fullName'] for t in tests if t['status'] == 'failed'}
            state, reason = verdict(code, tests, names, must_fail, suite_messages, timed_out)
            receipts.append({'control': name, 'file': path, 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': state == 'RED', 'verdict': state, 'reason': reason,
                             'restored': restored})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if state == 'RED' else state} {name} -> {len(failed)} failed ({reason})", flush=True)
            if not restored:
                raise SystemExit(f'the mutated file was not restored after control {index}')
            if state == 'INCONCLUSIVE':
                inconclusive(f'control {index} ({name})', reason)
            if state != 'RED':
                for title in sorted(failed ^ must_fail):
                    print(f"   {'undeclared' if title in failed else 'missing'}: {title}", flush=True)
                raise SystemExit(f'control did not fail at its declared assertions: {name}')
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        after = fingerprints(ROOT)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == after, 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
