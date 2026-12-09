#!/usr/bin/env python3
"""Mutation drill for the core hold switch per connector (owner ruling E492;
the Budgets design, sections 3.1 and 3.2; slice H1).

Each control edits ONE literal anchor in a DISPOSABLE COPY of the tree, runs
the two suites of the slice (the live suite src/__tests__/connectorHoldsLive.test.ts
against a REAL disposable PostgreSQL through the production routers, real
sockets and the in-process MCP ingress, plus the classifier census and its pure
predicates), and requires them to go red at EXACTLY the predeclared set of
tests, by an assertion (never a compile error, a suite that failed to run, or
a jest timeout). The controls withdraw, one at a time, the guards the design
names and the ones the slice adds beside them:

  - the gate itself, and the Agent under a held Connector;
  - the classifier (refusing nothing), its census (a claim joining the
    allow-list) and the Agent-mint refusal;
  - the connector predicate (a Connector link needs a parent) and the
    human-session exemption;
  - agents-only both ways (the Connector's own token, and its mints);
  - expiry on the database clock, the one-read memo and fail open;
  - the one-Account batch and the holder's reach;
  - the session-only set and release, the person-never-clears rule, the
    holder-only clear and its two reasons;
  - the release step-up, standing and audience, and the release window both
    ways (checked at all, and per holder);
  - the reads' audience, the Action Center standing and the owner-queue
    exclusion of bearers, and the Timeline reader;
  - the MCP holds list's filters (owner ruling E603), with the list's
    MCP/REST and four-plane parity tests in the declared sets above.

The source tree is never edited: its bytes are fingerprinted before and after.
The suites create their own principals with random handles, so the runs share
one database; nothing here creates, drops or restores a database.

PRECONDITION: a database whose Action Center Decision kind is not capped for an
administrator. The live suite's Action Center test (H) needs the hold it opens
to be listed, and an administrator's Decisions are listed oldest first up to
ACTIONS_KIND_CAP, so older pending Decisions left by other suites or drills
push it out. Run the drill on a fresh database, or (as the drill tier does, in
`drill_controls_connector`) after steps that leave the kind uncapped. The suite measures
this itself and fails with "NEEDS A FRESH DATABASE"; the drill then stops with
that refusal, at the baseline or at the control where it appears, and never
reads it as a red or a miss.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/connector-holds-mutations.py --output-dir /tmp/connector-holds-drill
  python3 scripts/connector-holds-mutations.py --describe   # checks every anchor, no database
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
LIVE = 'src/__tests__/connectorHoldsLive.test.ts'
CENSUS = 'src/__tests__/connectorHoldClassifier.test.ts'
SUITES = [LIVE, CENSUS]
GATE = 'backend/src/middleware/sharedAuthorization.ts'
CLASSIFIER = 'backend/src/utils/connectorHoldClassifier.ts'
HOLDS = 'backend/src/services/ConnectorHoldService.ts'
ROUTES = 'backend/src/routes/connectorHolds.ts'
HUB = 'backend/src/services/ApprovalHubService.ts'
ACTIONS = 'backend/src/services/NotificationActionsService.ts'
TIMELINE = 'backend/src/services/TimelineService.ts'
REGISTRY = 'backend/src/mcp/registry.ts'
SOURCES = [GATE, CLASSIFIER, HOLDS, ROUTES, HUB, ACTIONS, TIMELINE, REGISTRY]

# Tests, by title (the live suite's start with "CH ").
MIGRATION = 'CH migration 171: replay-safe, the three tables and their CHECKs and indexes by name, no transaction control'
GATE_REST = 'CH gate: a held Connector and its Agent are refused 423 USAGE_HOLD over REST, naming the connector, the reason and the release route'
GATE_MCP = 'CH gate over MCP: a refused tool answers USAGE_HOLD (HTTP 423); the bootstrap and the hold read still answer, byte-equal to REST'
ALLOW = 'CH allow-list: finish, stream, notes, release, lease heartbeat, parking PATCH, telemetry, reads and the hold read pass while held'
AGENTS_ONLY = 'CH agents-only: the Connector own token keeps working; its Agents, and its Agent mints on its own token, are refused'
EXPIRY = 'CH expiry is read on the database clock: a hold past its expiry no longer holds'
HUMAN = 'CH login sessions and Account bearers are never refused, even with a hold keyed on the Account itself'
OTHER = 'CH another Connector of the same Account is unaffected'
WIDEN = 'CH a hold never widens authority and leaves a concealed not-found as it was'
MEMO = 'CH one hold read per request across the four /tasks mounts, none for an allowed route, and a failed read lets the request pass'
BATCH = 'CH batch set is all or nothing over one Account; a foreign connector is the same 404 as an unknown one'
SET_REFUSALS = 'CH batch set refuses bearers (SESSION_ONLY) and a stranger session, and validates the body'
CLEAR = 'CH clear: a person never clears (HOLD_RELEASE_REQUIRED); the plugin holder clears its own holds with reset or budget-removed only'
RELEASE_REFUSALS = 'CH release refuses bearers, a missing or foreign-bound step-up and a stranger before anything changes'
RELEASE_OWNER = 'CH release by the owner lifts the hold, writes the release window, and the same holder may set again only for a new crossing'
ADMIN_RELEASE = 'CH only an administrator releases a hold an administrator opened; the owner releases a plugin-opened hold'
READS = 'CH reads: administrators read every hold, the Account its own connectors, a Connector its own; anything else is the same 404 as an unknown id'
BEARER_VIEW = 'CH a Connector or Agent bearer reading its own holds gets holder kinds and times, never the holder, closer or releaser ids'
MCP_LIST = 'CH MCP holds list: the REST list for the same bearer, field for field and filter for filter; a refused caller is refused alike and nothing leaks'
PLANES = 'CH planes (E537): the dashboard, REST, the CLI and MCP list the same holds to the same caller, and refuse the same caller'
VIEWER_ROLE = 'CH a viewer session never sets a hold (its ceiling is read only), and nothing is written'
ACTION_CENTER = 'CH Action Center: a hold in force is an item for the owning Account and administrators, never another session or a bearer'
TIMELINE_ARM = 'CH Timeline: set and released are listed to the owning Account and administrators only'
C_CENSUS = 'every mutating route the classifier allows while held is on the reviewed literal table, and nothing else is'
C_PARKING_ROUTES = 'the two Task PATCH routes are allowed for a parking body only'
C_READS = 'every read is allowed while held, except GET /tasks/next, which hands out work'
C_ANCHORS = 'the anchors the design names, by route'
C_PARKING = 'a parking body is status ideas/todo/stuck, autoStart false, blockedReason or notes, and nothing else'
P_PREDICATE = 'the connector predicate: a service link with a parent; an Account, its own bearer and a login session have none'
P_AGENTS = 'agents-only holds apply to the Agents only; every other hold to the Connector and its Agents'
ALL_TESTS = [MIGRATION, GATE_REST, GATE_MCP, ALLOW, AGENTS_ONLY, EXPIRY, HUMAN, OTHER, WIDEN, MEMO, BATCH, SET_REFUSALS, CLEAR,
             RELEASE_REFUSALS, RELEASE_OWNER, ADMIN_RELEASE, READS, BEARER_VIEW, MCP_LIST, PLANES, VIEWER_ROLE, ACTION_CENTER, TIMELINE_ARM,
             C_CENSUS, C_PARKING_ROUTES, C_READS, C_ANCHORS, C_PARKING, P_PREDICATE, P_AGENTS]

# Every live test that needs a held Connector to be refused.
HELD = {GATE_REST, GATE_MCP, ALLOW, AGENTS_ONLY, EXPIRY, OTHER, WIDEN, MEMO, RELEASE_REFUSALS}

# (name, file, anchor, replacement, the exact set of tests that must fail).
# Replacements keep every local read, so each mutant compiles (noUnusedLocals).
CONTROLS = [
    ('the gate is never asked', GATE,
     '  if (await refuseConnectorHold(req, res, mountedPath)) return;',
     "  if (mountedPath === '' && await refuseConnectorHold(req, res, mountedPath)) return;",
     HELD),
    ('the classifier refuses nothing', CLASSIFIER,
     '  if (allowListed(verb, path, body)) return false;',
     "  if (allowListed(verb, path, body) || path !== '') return false;",
     HELD | {C_CENSUS, C_PARKING_ROUTES, C_ANCHORS}),
    ('a progress route (claim) joins the allow-list unreviewed', CLASSIFIER,
     '(release|stream|notes|reports|references|finish)$`)',
     '(release|stream|notes|reports|references|finish|claim)$`)',
     {C_CENSUS, C_ANCHORS, GATE_MCP, WIDEN, MEMO}),
    ('an Agent mint (the start of a run) is not refused', CLASSIFIER,
     '  if (isRunStart(verb, path)) return true;',
     "  if (isRunStart(verb, path) && path === '') return true;",
     {GATE_REST, AGENTS_ONLY, C_CENSUS, C_ANCHORS}),
    ('a Connector link needs no parent', CLASSIFIER,
     "links.find((link) => link.kind === 'service' && link.parentPrincipalId !== null && link.parentPrincipalId !== undefined)",
     "links.find((link) => link.kind === 'service' && (link.parentPrincipalId !== null || link.principalId !== ''))",
     {P_PREDICATE}),
    ('only the acting link is read, so the Agent under a held Connector is not held', CLASSIFIER,
     'const connector = links.find(',
     'const connector = links.slice(0, 1).find(',
     {GATE_REST, GATE_MCP, ALLOW, AGENTS_ONLY, P_PREDICATE, MCP_LIST}),
    ('an Account chain counts its last link as its Connector', CLASSIFIER,
     '  return connector ? connector.principalId : null;',
     '  return connector ? connector.principalId : (links[links.length - 1]?.principalId ?? null);',
     {P_PREDICATE}),
    ('the human-session exemption: the principal itself may be held', GATE,
     '  return heldConnectorOf(req.delegationLinks);\n}',
     '  return heldConnectorOf(req.delegationLinks) ?? req.principal?.id ?? null;\n}',
     {HUMAN}),
    ('agents-only also holds the Connector own token', CLASSIFIER,
     '  return holds.filter((hold) => agent || !hold.agentsOnly);',
     '  return holds.filter((hold) => agent || !hold.agentsOnly || agent === agent);',
     {AGENTS_ONLY, P_AGENTS}),
    ('agents-only lets the Connector mint (the start of a run)', GATE,
     'actingIsAgent(req.delegationLinks) || isRunStart(req.method, path)',
     "actingIsAgent(req.delegationLinks) || (isRunStart(req.method, path) && path === '')",
     {AGENTS_ONLY}),
    ('the gate ignores expiry', HOLDS,
     'WHERE h.connector_id = $1::uuid AND h.closed_at IS NULL AND (h.expires_at IS NULL OR h.expires_at > now())',
     'WHERE h.connector_id = $1::uuid AND h.closed_at IS NULL AND (h.expires_at IS NULL OR h.expires_at IS NOT NULL)',
     {EXPIRY}),
    ('the hold read is not memoised per request', GATE,
     '  if (memo) return memo;',
     "  if (memo && req.method === 'NONE') return memo;",
     {MEMO}),
    ('a failed hold read refuses (fail closed)', GATE,
     "      logCaughtWarning('[Connector hold] hold read failed; the request passes (fail open)', err);\n      return null;",
     "      logCaughtWarning('[Connector hold] hold read failed; the request passes (fail open)', err);\n"
     "      return [{ id: 'fail-closed', agentsOnly: false, reasonText: 'x' } as HoldRow];",
     {MEMO}),
    ('a batch may name two Accounts', HOLDS,
     '    if (accounts.size !== 1) {',
     '    if (accounts.size !== 1 && ids.length === 0) {',
     {BATCH}),
    ('a holder reaches another Account connectors', HOLDS,
     "holder.kind === 'administrator' || String(r.account_id) === holderAccountId",
     "holder.kind === 'administrator' || String(r.account_id) === holderAccountId || r.account_id !== null",
     {BATCH, SET_REFUSALS, CLEAR}),
    ('an Account own bearer is treated as a person (set and release)', ROUTES,
     '  return isLoginSessionKind(req.authMethod) && !(req.delegationLinks && req.delegationLinks.length > 1)',
     '  return (isLoginSessionKind(req.authMethod) || req.authMethod !== undefined) && !(req.delegationLinks && req.delegationLinks.length > 1)',
     {SET_REFUSALS, RELEASE_REFUSALS}),
    ('a person may clear (not only release)', ROUTES,
     '  if (humanSession(req)) {',
     "  if (humanSession(req) && req.method === 'NONE') {",
     {CLEAR}),
    ('a holder clears with any reason', HOLDS,
     "    if (typeof body.reason !== 'string' || !HOLDER_CLEAR_REASONS.includes(body.reason)) {",
     "    if (typeof body.reason !== 'string') {",
     {CLEAR}),
    ('a holder clears holds it did not open', HOLDS,
     'WHERE connector_id = ANY($1::uuid[]) AND holder_principal_id = $2 AND closed_at IS NULL',
     'WHERE connector_id = ANY($1::uuid[]) AND $2::uuid IS NOT NULL AND closed_at IS NULL',
     {CLEAR}),
    ('a release burns no step-up (any token string passes)', HOLDS,
     "      const stepUp = await stepUpService.consume(client, {\n"
     "        token: body.stepUpToken, principalId: input.viewer.principalId, action: CONNECTOR_HOLD_RELEASE_STEP_UP_ACTION, targetId: input.holdId,\n"
     "      });",
     "      const stepUp = { tokenId: String(body.stepUpToken), method: typeof stepUpService };",
     {RELEASE_REFUSALS}),
    ('the owner releases a hold an administrator opened', HOLDS,
     "!(ownAccount && row.holderKind !== 'administrator')",
     '!(ownAccount)',
     {ADMIN_RELEASE}),
    ('a release reads the hold as an administrator (no concealment)', HOLDS,
     '      const row = await this.get(input.viewer, input.holdId, client);',
     '      const row = await this.get({ ...input.viewer, administrator: true }, input.holdId, client);',
     {RELEASE_REFUSALS}),
    ('the release window is not checked', HOLDS,
     '      if (body.newCrossing !== true) {',
     '      if (body.newCrossing !== true && ids.length === 0) {',
     {RELEASE_OWNER, ADMIN_RELEASE}),
    ('the release window binds every holder, not only the one released', HOLDS,
     'WHERE connector_id = ANY($1::uuid[]) AND holder_principal_id = $2 AND until_at > now()',
     'WHERE connector_id = ANY($1::uuid[]) AND $2::uuid IS NOT NULL AND until_at > now()',
     {RELEASE_OWNER, ADMIN_RELEASE}),
    ('an Account reads every Account holds', HOLDS,
     '  if (viewer.accountId) { params.push(viewer.accountId); return `h.account_id = $${params.length}::uuid`; }',
     '  if (viewer.accountId) { params.push(viewer.accountId); return `$${params.length}::uuid IS NOT NULL`; }',
     {READS, RELEASE_REFUSALS, MCP_LIST, PLANES}),
    ('a Connector bearer reads the holder, closer and releaser ids of its own holds', HOLDS,
     "  const identities = !(viewer && viewer.chainConnectorId !== null);",
     "  const identities = !(viewer && viewer.chainConnectorId === 'never');",
     {BEARER_VIEW, MCP_LIST}),
    ('a viewer session sets a hold', ROUTES,
     "  return !scopesForRole(role).some((scope) => !scope.endsWith(':read'));",
     "  return !scopesForRole(role).some((scope) => !scope.endsWith(':read')) && role === 'never';",
     {VIEWER_ROLE}),
    ('the Action Center lists every hold to every session', HOLDS,
     "(params.push(viewer.principalId), `h.account_id = $${params.length}::uuid`)",
     "(params.push(viewer.principalId), `$${params.length}::uuid IS NOT NULL`)",
     {ACTION_CENTER, PLANES}),
    ('the owner may release from the Action Center a hold an administrator opened', HUB,
     "      decidable: viewer.administratorOk || (row.accountId === viewer.principalId && row.holderKind !== 'administrator'),",
     '      decidable: viewer.administratorOk || row.accountId === viewer.principalId,',
     {ACTION_CENTER}),
    ('the owner queue lists a hold to a bearer', ACTIONS,
     "        if (item.kind === 'decision' && item.reasons.includes(CONNECTOR_HOLD_KIND)) continue;",
     "        if (item.kind === 'decision' && item.reasons.includes(CONNECTOR_HOLD_KIND) && item.key === '') continue;",
     {ACTION_CENTER}),
    ('the Timeline arm is read by any Account', TIMELINE,
     '      : `(ue.account_id = ${me()}::uuid',
     '      : `(ue.account_id IS NOT NULL AND ${me()}::uuid IS NOT NULL',
     {TIMELINE_ARM}),
    # Owner ruling E603: the MCP holds list passes the route's own filters through, unchanged.
    ('the MCP holds list drops the caller filters', REGISTRY,
     "      for (const key of ['state', 'connectorId']) if (args[key] !== undefined) query[key] = String(args[key]);",
     "      for (const key of ['state', 'connectorId']) if (args[key] !== undefined && key === 'never') query[key] = String(args[key]);",
     {MCP_LIST, PLANES}),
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


# The live suite's own precondition refusal (a polluted database), never a verdict on a guard.
FRESH_DATABASE = 'NEEDS A FRESH DATABASE'


def require_fresh(found: dict, label: str) -> None:
    refusals = sorted({m[m.index(FRESH_DATABASE):].splitlines()[0] for _s, m in found.values() if FRESH_DATABASE in m})
    if refusals:
        raise RuntimeError(f'{label}: the database is not fresh enough for this drill: {refusals[0]}. '
                           'Run it on a fresh database (see PRECONDITION in this file).')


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
        require_fresh(baseline, 'baseline')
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
            require_fresh(found, f'control {name!r}')
            failed = {t for t, (status, _m) in found.items() if status == 'failed'}
            passed = {t for t, (status, _m) in found.items() if status == 'passed'}
            bad = [t for t in failed if NOT_AN_ASSERTION.search(found[t][1])]
            exact = failed == expected and passed == set(ALL_TESTS) - expected and not bad
            receipts.append({'control': name, 'file': rel, 'expected': sorted(expected), 'failed': sorted(failed),
                             'notAnAssertion': sorted(bad), 'exact': exact})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2), encoding='utf-8')
            print(('EXACT ' if exact else 'MISMATCH ') + name, flush=True)
            if not exact and os.environ.get('CONNECTOR_HOLDS_DRILL_DISCOVER') != '1':
                raise RuntimeError(f'control {name!r}: expected {sorted(expected)}, failed {sorted(failed)}, '
                                   f'not an assertion {sorted(bad)}')
        if not all(receipt['exact'] for receipt in receipts):
            raise RuntimeError('one or more controls were not exact (see receipts.json)')
        restored = outcomes(run_suite(copy, out, 'restored', env))
        require_fresh(restored, 'restored')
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
