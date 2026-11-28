#!/usr/bin/env python3
"""Mutation drill for the Knowledge Access tab (F14 line 3, slice F14-3b, design
ratified as E497, section 3.2, choice C4: a new read authority).

Each control below edits ONE literal anchor in a disposable copy of the tree and
runs the slice's suites, the live one against a REAL disposable PostgreSQL
through the production routers:

  backend/src/__tests__/knowledgeSourceAccessLive.test.ts      (owners, a Group manager, a write grant, stored rows, router)
  backend/src/__tests__/knowledgeSourceAccess.test.ts          (the gate, the viewer, the fields, no database)
  frontend/src/components/knowledge/KnowledgeAccess.test.tsx   (the tab, vitest)
  frontend/src/pages/KnowledgePage.tabs.test.tsx               (who sees the tab, vitest)

The controls remove one guard each: the refusal of every machine credential
but an rh_ bearer, the bearer's Account role and its Account's status (owner
ruling E548: a bearer reads as its Account and never gets the administrator
view), the services:read route ceiling, the caller's own point read of the
source, the resolved principal, the administrator question, the owner tier's
owner-source basis and its enumeration over the caller's own predicate, the change-request owner tier, the
viewer's own queryable set and the filing door's service read, the identical
404, the empty answer for no standing; in what an owner receives, the writer
rows' administration fields, the adder, the subject id, the narrowed grant read
and the account selection; in "delivered", each condition of the exporter's
filter; the stale mark and the exported mark; and, in the page, the core's
answer before the tab is shown, the owner scope before the core is asked, the
request button on a Project outside the export, the board source, the dialog's
starting compartment and the tab list itself.

Two guards have no control of their own, because each is held by a second,
independent conjunct and a mutant of either alone is equivalent: the board
source is excluded from the administrator's addressable set AND has no query
endpoint (accessSourceRow), so dropping either one still answers 404; and a
bearer whose Account chain does not resolve is refused both by the missing
Account id AND by the Account lookup that follows it.

Each run gets one of three verdicts:
  RED           every test ran, and exactly the declared tests failed, each at
                an assertion.
  MISS          every test ran to an assertion, and the failed set is not the
                declared set (none failed, or others did).
  INCONCLUSIVE  the suites did not reach the declared assertions (a timeout, a
                compile error, a suite that did not load, an unreachable
                database, a test that failed by a thrown error). No verdict on
                the control; the drill still fails (exit status 3).
A jest failure is at an assertion when its message carries `expect(`; a vitest
failure when every message is an assertion's own (`expected ...`, or a jest-dom
matcher's `expect(element)...`) or a Testing Library query that found nothing
(`Unable to find ...`). Every control declares a different set, so no two can be
satisfied by one assertion. The source tree is never edited: its bytes are
fingerprinted before and after.

Every run (the baseline and each control) starts on the SAME fresh database: a
template is built once by loading the base schema and running every migration
into a new, empty database, and before each run the named database is dropped
and recreated from it. The named database is copied aside first and restored
from that copy at the end, so the job's later steps see it unchanged.

The backend and frontend dependencies must both be installed (`npm ci` in
backend/ and frontend/); the copy links both node_modules directories.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \
    python3 scripts/knowledge-source-access-mutations.py --output-dir /tmp/knowledge-source-access-drill
  python3 scripts/knowledge-source-access-mutations.py --describe   # checks every anchor, no database
  ... --discover   # runs every control and records the tests it fails, without judging (re-anchoring aid)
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
SUITES = ['src/__tests__/knowledgeSourceAccessLive.test.ts', 'src/__tests__/knowledgeSourceAccess.test.ts']
FRONTEND_SUITES = ['src/components/knowledge/KnowledgeAccess.test.tsx', 'src/pages/KnowledgePage.tabs.test.tsx']
ROUTES = 'backend/src/routes/knowledgeSourcePages.ts'
SCOPES = 'backend/src/utils/scopeMap.ts'
CRS = 'backend/src/services/ChangeRequestService.ts'
SERVICE = 'backend/src/services/KnowledgeSourceAccess.ts'
MODEL = 'frontend/src/components/knowledge/knowledgeAccess.ts'
TAB = 'frontend/src/components/knowledge/KnowledgeAccess.tsx'
PAGE = 'frontend/src/pages/KnowledgePage.tsx'
DIALOG = 'frontend/src/components/approvals/RequestChangeDialog.tsx'

# The declared tests, by their full names (describe titles then test title, as the runners report them).
T01 = "(B) a bearer reads through its OWN effective authority enumerates the owner tier from the caller's own predicate: an owner whose Project sorts last, behind ten thousand others, sees it"
T02 = "(B) a bearer reads through its OWN effective authority gives a Connector whose own objects are [] the same 404 for a source it cannot GET, as GET /services/{id} does"
T03 = "(B) a bearer reads through its OWN effective authority refuses a Connector without services:read at the route ceiling, on REST and over MCP, and reads nothing"
T04 = "(D) delivered is the lifecycle exporter filter marks each administrator row delivered or not, with the reason, the adder and the approval export state"
T05 = "(D) delivered is the lifecycle exporter filter names the first failing condition of the exporter filter: a Group the source does not declare"
T06 = "(D) delivered is the lifecycle exporter filter names the first failing condition of the exporter filter: a Project outside the selection"
T07 = "(D) delivered is the lifecycle exporter filter names the first failing condition of the exporter filter: a disabled Account"
T08 = "(D) delivered is the lifecycle exporter filter names the first failing condition of the exporter filter: a service identity"
T09 = "(D) delivered is the lifecycle exporter filter names the first failing condition of the exporter filter: an Account outside the selection"
# The case was renamed when an inactive Project came to refuse writes only (reads still deliver).
T10 = "(D) delivered is the lifecycle exporter filter names the first failing condition of the exporter filter: a write grant on an inactive Project"
T11 = "(D) the administrator's rows, by the exporter's own filter reads every Project of the selection with delivered and the reason, the adder, the consent count and the writers"
T12 = "(F) what an owner never receives carries no consent count, account selection, subject id, delivery reason, approval state or adder name"
T13 = "(F) what an owner never receives lists only the owner's Projects and asks the grant table for those Projects only"
T14 = "(F) what an owner never receives shows the shared writers as accountId and label only"
T15 = "(F) what an owner's answer never carries has no consent count, account selection, subject id, delivery reason or adder name, and the writers as id and label"
T16 = "(G) the Access read is a login-session or rh_ bearer read refuses a login session with no resolved principal"
T17 = "(G) the Access read is a login-session or rh_ bearer read refuses an rh_ bearer whose Account is not active, even an administrator's"
T18 = "(G) the Access read is a login-session or rh_ bearer read refuses the legacy API key with the act code and reads nothing"
T19 = "(G) the gates reads an rh_ bearer as its Account: a Connector of a Project owner gets that owner's answer; a parentless root bearer that owns nothing gets empty rows"
T20 = "(G) the gates refuses the legacy API key with the act code"
T21 = "(M) the four planes agree (E537, E548) a Project owner: the dashboard session, REST, the CLI bearer and the MCP tool return the same rows"
T22 = "(M) the four planes agree (E537, E548) an administrator: the dashboard session reads every row, while the administrator's Connector and an Agent under it read at most the owner view, on REST and over MCP"
T23 = "(M) the four planes agree (E537, E548) conceals alike on every plane: the board source, a hidden source, an unknown and a malformed id"
T24 = "(N) a source the viewer may not address answers one 404 answers the byte-identical body for the board source, a hidden, an unknown and a malformed id (owner arm), the same as the status read"
T25 = "(N) a source the viewer may not address answers one 404 answers the same 404 for the board source, an unknown and a malformed id (administrator arm)"
T26 = "(N) one 404 for every source the viewer may not address is byte-identical for the board source, a source outside the set, an unknown and a malformed id"
T27 = "(O) a Project owner sees only the Projects the owner tier gives it answers 200 with empty rows, never 403, to a WRITE grant holder and to an Account with no standing"
T28 = "(O) a Project owner sees only the Projects the owner tier gives it shows a Group manager the Group's Project"
T29 = "(O) a Project owner sees only the Projects the owner tier gives it shows each owner its own Project only, marked exported"
T30 = "(V) the viewer is decided by the server answers 200 with empty rows, never 403, to a session that owns no Project, and reads no grant row"
T31 = "(V) the viewer is decided by the server lets no request parameter choose the viewer"
T32 = "(V) the viewer is decided by the server never gives an rh_ bearer that is not an administrator bearer the administrator view, not even an administrator's other Connector: at most the owner view"
T33 = "(V) the viewer is decided by the server reads every source through the caller's own point authority first: a source it cannot GET is the same 404, for an administrator too"
T34 = "(V) the viewer is decided by the server reads the owner view for a session the change-request owner tier admits, from ownedProjectIds over its own predicate"
T35 = "(X) the export selection is as of the last signed snapshot marks the selection stale after sixty seconds"
T36 = "Request a change opens on that source's knowledge compartment"
T37 = "a person the core gives no standing sees no Access tab"
T38 = "a person without the owner scope is not even asked"
T39 = "an administrator reads each grant's delivery, the snapshot's age, the account selection, the consent count and the writer panel"
T40 = "an exported Project offers Request a change; a Project outside the export does not"
T41 = "choosing another source reads that source"
T42 = "no live export says so; a source not available says so; a failed read offers Retry"
T43 = "the page has a Search tab, selected first, and a Sources tab, as one APG tablist with its tabpanel"
T44 = "the tab is shown to an administrator without asking, and a session without the owner scope is never asked"
T45 = "the tab is shown to an owner once the core says so, and to nobody the core gives no standing"
# Owner ruling E612 (slice KA-1): the administrator bearer.
T46 = "(V) the viewer is decided by the server gives an administrator bearer (her Main, owner ruling E612) the administrator view, exactly as her session reads it"
# F14 D-5: the page's Notes tab test also checks the exact tablist order for a viewer with no Access standing.
T_D5_NOTES_TAB = "the Notes tab appears only when a queryable source declares notes support, reads nothing until opened, and shares the reader (F14 ?3.6, notes design ?6 N9, D-5)"

# (name, file, anchor, replacement, the exact set of tests that must fail)
CONTROLS = [
    # --- the gate (routes) ---
    ('admit every machine credential, the legacy API key included', ROUTES,
     "  if (!loginSession && !isBearerCredentialKind(req.authMethod)) return administrator as Refusal;",
     "  if (!loginSession && !isBearerCredentialKind(req.authMethod) && Date.now() < 0) return administrator as Refusal;",
     {T18, T20}),
    ("give an rh_ bearer of an administrator's Account the administrator view", ROUTES,
     "  const administrator = (await administratorBearerOf(req)).ok;",
     "  const administrator = (await administratorBearerOf(req)).ok || account.role === 'admin' || account.role === 'operator';",
     {T22, T32}),
    ('drop the services:read route ceiling', SCOPES,
     r"  { pattern: /^\/knowledge-source-access\/[^/]+$/, methods: ['GET'], scope: 'services:read' },",
     r"  { pattern: /^\/knowledge-source-access\/[^/]+$/, methods: ['GET'], scope: 'authenticated' },",
     {T03}),
    ('let a bearer of an Account that is not active read', ROUTES,
     "  if (!account || account.status !== 'active') return PRINCIPAL_REFUSAL;",
     "  if (!account) return PRINCIPAL_REFUSAL;",
     {T17}),
    ('drop the resolved-principal requirement', ROUTES,
     "  if (!accountId) return PRINCIPAL_REFUSAL;\n  if (req.scopes?.includes(ROOT_SCOPE)) return { ok: true, administrator: true",
     "  if (!accountId && Date.now() < 0) return PRINCIPAL_REFUSAL;\n  if (req.scopes?.includes(ROOT_SCOPE)) return { ok: true, administrator: true",
     {T16}),
    ('make every login session an administrator', ROUTES,
     "  return { ok: true, administrator: administrator.ok, accountId: String(accountId) };",
     "  return { ok: true, administrator: true, accountId: String(accountId) };",
     {T01, T12, T13, T14, T15, T19, T21, T23, T24, T26, T27, T28, T29, T30, T31, T34}),
    ('let a write grant count as the owner tier', CRS,
     "          if (!OWNER_SOURCE_BASES.has(source.basis) || !row[`source_${index}`]) return false;",
     "          if ((!OWNER_SOURCE_BASES.has(source.basis) && OWNER_SOURCE_BASES.size < 0) || !row[`source_${index}`]) return false;",
     {T19, T22, T27}),
    ("enumerate only the early part of the owner's id space", CRS,
     "WHERE COALESCE((${decision.sql}), FALSE) ORDER BY ${resource.id}`, decision.params);",
     "WHERE COALESCE((${decision.sql}), FALSE) AND ${resource.id}::text < 'ffffffff' ORDER BY ${resource.id}`, decision.params);",
     {T01}),
    ('let an owner address every capable source', ROUTES,
     "  const queryable = await listQueryableSources(req);",
     "  const queryable = await knowledgeSourceService.listKnowledgeCapableSources(); void req;",
     {T23, T24, T26}),
    ("skip the caller's own point read of the source", ROUTES,
     "      if (addressable) addressable = await sourceReadable(req, id);",
     "      if (addressable && Date.now() < 0) addressable = await sourceReadable(req, id);",
     {T33}),
    ('answer a hidden source with a different 404', ROUTES,
     "sendApiError(res, 404, ACCESS_NOT_FOUND.code, ACCESS_NOT_FOUND.message);",
     "sendApiError(res, 404, ACCESS_NOT_FOUND.code, `${ACCESS_NOT_FOUND.message}: ${id}`);",
     {T02, T23, T24, T25, T26, T33}),
    ('give a session with no standing the owner view', ROUTES,
     "      viewer = owned.length > 0 ? { kind: 'owner', projectIds: owned } : { kind: 'none' };",
     "      viewer = { kind: 'owner', projectIds: owned };",
     {T19, T22, T27, T30, T31}),
    # --- what an owner receives (service) ---
    ("give an owner the writer list's administration fields", SERVICE,
     "      sharedWriters: { scope: SHARED_WRITER_SCOPE, writers: listed.writers.map(({ accountId, label }) => ({ accountId, label })) },",
     "      sharedWriters: { scope: SHARED_WRITER_SCOPE, writers: listed.writers },",
     {T12, T14, T15}),
    ('tell an owner who added a row', SERVICE,
     "        addedBy: g.added_by === 'system' ? 'system' : 'person',",
     "        addedBy: g.added_by,",
     {T12, T13, T15}),
    ("give an owner the subject's id", SERVICE,
     "          subject: { type: subjectType === 'group' ? 'group' : 'account', label: subjectLabel(g, accounts, groups) },",
     "          subject: { type: subjectType === 'group' ? 'group' : 'account', id: String(g.subject_id), label: subjectLabel(g, accounts, groups) },",
     {T12, T13, T15, T29}),
    ("read every Project's grants for an owner", SERVICE,
     "    const grants = owned.length ? await readAccessGrants(queryable, source.id, owned) : [];",
     "    const grants = owned.length ? await readAccessGrants(queryable, source.id, null) : [];",
     {T13}),
    ('tell an owner the account selection', SERVICE,
     "      export: { live: view.live, recordedAt: view.recordedAt, stale: view.stale, staleAfterSeconds: view.staleAfterSeconds, projectSelection: view.projectSelection },",
     "      export: { ...view, accountSelection: selection ? { mode: selection.accountSelection, count: selection.accountIds.size } : null },",
     {T12, T15}),
    # --- delivered, by the exporter's filter (service) ---
    ('deliver to an Account outside the export', SERVICE,
     "    if (selection.accountSelection !== 'all-human' && !selection.accountIds.has(lower(subject.id))) {",
     "    if (selection.accountSelection !== 'all-human' && Date.now() < 0) {",
     {T04, T09, T11}),
    ('deliver on an inactive Project', SERVICE,
     # An inactive Project now refuses only writes (reads are still delivered).
     "  if (project.status !== 'active' && input.operation === 'write') return { delivered: false, reason: 'project-inactive' };\n",
     "",
     # The positive delivery case also asserts the inactive-Project write refusal.
     {T10, "(D) delivered is the lifecycle exporter filter delivers an exported active human Account and a relevant Group, and every human Account in all-human mode"}),
    ('deliver to a Group the source does not use', SERVICE,
     "  if (!input.groupExists || !input.relevantGroups.has(lower(subject.id))) return { delivered: false, reason: 'group-not-relevant' };",
     "  if (!input.groupExists) return { delivered: false, reason: 'group-not-relevant' };",
     {T05, T11}),
    ('deliver to an identity that is not a person', SERVICE,
     "    if (input.account.kind !== 'human') return { delivered: false, reason: 'subject-not-human' };\n",
     "",
     {T08}),
    ('deliver to a disabled Account', SERVICE,
     "    if (input.account.status !== 'active') return { delivered: false, reason: 'subject-inactive' };\n",
     "",
     {T07}),
    ('never mark the snapshot stale', SERVICE,
     "    live: true, recordedAt: selection.recordedAt, stale: age > ACCESS_STALE_AFTER_SECONDS,",
     "    live: true, recordedAt: selection.recordedAt, stale: age < 0,",
     {T35}),
    ('mark a Project outside the selection exported', SERVICE,
     "  return selection.projectSelection === 'all-projects' || selection.projectIds.has(lower(projectId));",
     "  return selection.projectSelection === 'all-projects' || projectId.length > 0;",
     {T06}),
    # --- the tab and the page ---
    ("show the tab without the core's owner answer", MODEL,
     "  return result.ok && result.access.viewer === 'owner' ? 'owner' : null;",
     "  return result.ok ? 'owner' : null;",
     {T37, T45}),
    ('ask the core without the owner scope', MODEL,
     "  if (!Array.isArray(input.scopes) || !input.scopes.includes('projects:write')) return null;\n",
     "",
     # Without the scope gate the page asks the core for a person without the
     # owner scope before the Sources tab is opened, which T43 also refuses.
     {T38, T43, T44}),
    ('address the board source', MODEL,
     "  return sources.filter((source) => source.inProcess !== true && source.slug !== 'board');",
     "  return sources.filter((source) => source.id.length > 0);",
     {T36, T39, T41, T42, T45}),
    ('offer a request on a Project outside the export', TAB,
     "    {project.exported\n      ? <RequestChangeButton",
     "    {project.exported || project.id.length > 0\n      ? <RequestChangeButton",
     {T40}),
    ("open the dialog on grant rows instead of the source's compartment", DIALOG,
     "(target.kind === 'project' && Boolean(target.knowledgeSourceId))",
     "(target.kind === 'project' && target.knowledgeSourceId === '')",
     {T36}),
    ('show the Access tab to everyone', PAGE,
     # Card 864da0f4 (knowledge views S4): the Notes tab now also shows for a source that declares the note list.
     # Card 4efb6f86 (KV-8): the ?tab=access -> Notes -> Search test also requires a viewer who never gets Access.
     "  const tabOptions=[...KNOWLEDGE_TAB_OPTIONS,...(accessViewer?[ACCESS_TAB_OPTION]:[]),...(hasNotes?[NOTES_TAB_OPTION]:[]),...(hasGraph?[GRAPH_TAB_OPTION]:[])];",
     "  const tabOptions=[...KNOWLEDGE_TAB_OPTIONS,ACCESS_TAB_OPTION,...(hasNotes?[NOTES_TAB_OPTION]:[]),...(hasGraph?[GRAPH_TAB_OPTION]:[])];",
     # KV-G6b: the Graph tab case asserts the exact tab list, which a universal Access tab breaks.
     {T37, T38, T43, T_D5_NOTES_TAB, 'after a ?tab=access link for a viewer who never gets Access, Notes then Search leaves no tab in the address',
      'KV-G6b+TAB: Graph tab appears when s.notes?.list === true or sourceDeclaresGraph(s), reads nothing until opened, and degrades cleanly on pre-G6a source_protocol_error'}),
    # --- the administrator bearer (owner ruling E612, slice KA-1) ---
    ("never give an administrator bearer the administrator view", ROUTES,
     "  const administrator = (await administratorBearerOf(req)).ok;",
     "  const administrator = (await administratorBearerOf(req)).ok && Date.now() < 0;",
     {T46}),
]

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')
NOT_MEASURED = (
    ('a hook or test outlived its budget', r'Exceeded timeout|Test timed out|Hook timed out'),
    ('a frontend module did not load', r'Failed to load url|Failed to resolve import|Transform failed'),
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


FRESH_DATABASE_JS = r"""
const { Client } = require(process.argv[1]);
const [url, statements] = [new URL(process.argv[2]), JSON.parse(process.argv[3])];
url.pathname = '/postgres';
(async () => {
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try { for (const statement of statements) await client.query(statement); } finally { await client.end(); }
})().catch((error) => { console.error(String(error && error.message)); process.exit(1); });
"""


def database_names():
    name = unquote(urlparse(os.environ['RELAYHALL_TEST_DB_URL']).path.lstrip('/'))
    if not re.fullmatch(r'[a-z0-9_]+', name):
        raise SystemExit('the test database name must be lower-case letters, digits and underscores')
    return name, f'{name}_ksadrill_template', f'{name}_ksadrill_original'


def database_statements(statements):
    """Run maintenance statements against the server of RELAYHALL_TEST_DB_URL (never through a shell)."""
    pg = str(ROOT / 'backend/node_modules/pg')
    result = subprocess.run(['node', '-e', FRESH_DATABASE_JS, pg, os.environ['RELAYHALL_TEST_DB_URL'], json.dumps(statements)],
                            capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        raise SystemExit(f'database maintenance failed: {result.stderr.strip()[:300]}')


def migrate_fresh(database):
    """Load the base schema and run every migration into `database`, through the
    repository's own scripts, with the server and credentials of RELAYHALL_TEST_DB_URL."""
    url = urlparse(os.environ['RELAYHALL_TEST_DB_URL'])
    env = {**os.environ, 'DB_HOST': url.hostname or '', 'DB_PORT': str(url.port or 5432), 'DB_NAME': database,
           'DB_USER': unquote(url.username or ''), 'DB_PASSWORD': unquote(url.password or '')}
    for command in (['node', 'scripts/load-base-schema.js'], ['npm', 'run', '-s', 'migrate']):
        result = subprocess.run(command, cwd=ROOT / 'backend', env=env, capture_output=True, text=True, timeout=900)
        if result.returncode != 0:
            raise SystemExit(f'migrating the fresh template failed at {command[-1]}: {result.stderr.strip()[-300:]}')


def fresh_database():
    name, template, _ = database_names()
    database_statements([f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)', f'CREATE DATABASE "{name}" TEMPLATE "{template}"'])


def run_runner(name, command, cwd, report, log_path, env=None):
    timed_out = False
    with log_path.open('w') as log:
        try:
            code = subprocess.run(command, cwd=cwd, stdout=log, stderr=subprocess.STDOUT, env=env,
                                  timeout=SUITE_RUN_TIMEOUT_SECONDS).returncode
        except subprocess.TimeoutExpired:
            code, timed_out = None, True
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [dict(a, runner=name, fullName=a['fullName'].strip())
             for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = ' '.join(str(f.get('message', '')) for f in result.get('testResults', []))
    return code, tests, suite_messages, timed_out


def run_suites(copy, out, label):
    backend = run_runner(
        'jest',
        ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
         '--runTestsByPath', *SUITES, '--json', f'--outputFile={out / f"{label}.json"}'],
        copy / 'backend', out / f'{label}.json', out / f'{label}.log')
    frontend = run_runner(
        'vitest',
        ['node', 'node_modules/vitest/vitest.mjs', 'run', '--pool=forks', '--maxWorkers=1', '--minWorkers=1',
         *FRONTEND_SUITES, '--reporter=json', f'--outputFile={out / f"{label}.frontend.json"}'],
        copy / 'frontend', out / f'{label}.frontend.json', out / f'{label}.frontend.log',
        env=dict(os.environ, NODE_ENV='test'))
    codes = [backend[0], frontend[0]]
    code = None if None in codes else max(codes)
    suite_messages = re.sub(r'\x1b\[[0-9;]*m', '', backend[2] + ' ' + frontend[2])
    return code, backend[1] + frontend[1], suite_messages, backend[3] or frontend[3]


def at_assertion(test):
    messages = [re.sub(r'\x1b\[[0-9;]*m', '', m) for m in test.get('failureMessages', [])]
    if test['runner'] == 'vitest':
        return bool(messages) and all(re.match(r'(TestingLibraryElementError: )?(expected |Unable to find |expect\()', m) for m in messages)
    return 'expect(' in '\n'.join(messages)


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
        return 'INCONCLUSIVE', f'{len(thrown)} test(s) failed by a thrown error, not an assertion: ' + \
            '; '.join(t['fullName'] for t in thrown)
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
    parser.add_argument('--discover', action='store_true',
                        help='run every control and record the tests it fails, without judging (a re-anchoring aid)')
    args = parser.parse_args()

    for _, path, anchor, replacement, _ in CONTROLS:
        once((ROOT / path).read_text(encoding='utf-8'), anchor, replacement)
    sets = [frozenset(c[4]) for c in CONTROLS]
    if len(set(sets)) != len(sets) and not args.discover:
        raise SystemExit('two controls declare the same set of tests')
    if args.describe:
        print(json.dumps([{'control': c[0], 'file': c[1], 'mustFail': sorted(c[4])} for c in CONTROLS], indent=2))
        return

    require_disposable_database()
    for side in ('backend', 'frontend'):
        if not (ROOT / side / 'node_modules').is_dir():
            raise SystemExit(f'{side}/node_modules is missing: run npm ci in {side}/ first')
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='knowledge-source-access-drill-'))
    receipts = []
    database, template, original = database_names()
    # The named database is copied aside (restored at the end); the template is
    # a fresh database, migrated here, never a copy of the named one.
    database_statements([f'DROP DATABASE IF EXISTS "{template}" WITH (FORCE)',
                         f'DROP DATABASE IF EXISTS "{original}" WITH (FORCE)',
                         f'CREATE DATABASE "{original}" TEMPLATE "{database}"',
                         f'CREATE DATABASE "{template}"'])
    try:
        migrate_fresh(template)
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        (copy / 'frontend/node_modules').symlink_to((ROOT / 'frontend/node_modules').resolve(), target_is_directory=True)

        fresh_database()
        code, tests, suite_messages, timed_out = run_suites(copy, out, 'baseline')
        names = {t['fullName'] for t in tests}
        state, reason = verdict(code, tests, names, set(), suite_messages, timed_out)
        if state == 'INCONCLUSIVE':
            inconclusive('baseline', reason)
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        if args.discover:
            found = []
            for index, (name, path, anchor, replacement, _) in enumerate(CONTROLS, start=1):
                target = copy / path
                source_text = target.read_text(encoding='utf-8')
                target.write_text(once(source_text, anchor, replacement), encoding='utf-8')
                try:
                    fresh_database()
                    code, tests, suite_messages, timed_out = run_suites(copy, out, f'control-{index}')
                finally:
                    target.write_text(source_text, encoding='utf-8')
                failing = [t for t in tests if t['status'] == 'failed']
                found.append({'control': name, 'failed': sorted(t['fullName'] for t in failing),
                              'thrown': sorted(t['fullName'] for t in failing if not at_assertion(t)),
                              'ran': len(tests), 'timedOut': timed_out})
                (out / 'discover.json').write_text(json.dumps(found, indent=2))
                print(f'{name}: {len(failing)} failed', flush=True)
            return
        for _, _, _, _, must_fail in CONTROLS:
            if not must_fail <= names:
                raise SystemExit(f'a declared test is absent from the suites: {sorted(must_fail - names)}')

        for index, (name, path, anchor, replacement, must_fail) in enumerate(CONTROLS, start=1):
            target = copy / path
            source_text = target.read_text(encoding='utf-8')
            target.write_text(once(source_text, anchor, replacement), encoding='utf-8')
            try:
                fresh_database()
                code, tests, suite_messages, timed_out = run_suites(copy, out, f'control-{index}')
            finally:
                target.write_text(source_text, encoding='utf-8')
            failed = {t['fullName'] for t in tests if t['status'] == 'failed'}
            state, reason = verdict(code, tests, names, must_fail, suite_messages, timed_out)
            receipts.append({'control': name, 'file': path, 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': state == 'RED', 'verdict': state, 'reason': reason})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if state == 'RED' else state} {name} -> {len(failed)} failed ({reason})", flush=True)
            if state == 'INCONCLUSIVE':
                inconclusive(f'control {index} ({name})', reason)
            if state != 'RED':
                for title in sorted(failed ^ must_fail):
                    print(f"   {'undeclared' if title in failed else 'missing'}: {title}", flush=True)
                raise SystemExit(f'control did not fail at its declared assertions: {name}')
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        database_statements([f'DROP DATABASE IF EXISTS "{database}" WITH (FORCE)',
                             f'CREATE DATABASE "{database}" TEMPLATE "{original}"',
                             f'DROP DATABASE IF EXISTS "{original}" WITH (FORCE)',
                             f'DROP DATABASE IF EXISTS "{template}" WITH (FORCE)'])
        after = fingerprints(ROOT)
        (out / 'closure.json').write_text(json.dumps({
            'sourceUnchanged': before == after, 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    print(f'all {len(receipts)} controls red at their declared assertions; source unchanged')


if __name__ == '__main__':
    main()
