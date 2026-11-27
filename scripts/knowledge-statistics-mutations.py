#!/usr/bin/env python3
"""Mutation drill for the Knowledge status panel's recorded figures (F14 line 3,
slice F14-3c, design ratified as E497, sections 3.1 and 3.4).

Each control below edits ONE literal anchor in a disposable copy of the tree and
runs the slice's suites, the live one against a REAL disposable PostgreSQL
through the production routers:

  backend/src/__tests__/knowledgeStatisticsLive.test.ts        (several Accounts and Connectors, stored audit rows, router)
  backend/src/__tests__/knowledgeStatistics.test.ts            (the audience gate and the aggregate-only rule, no database)
  frontend/src/components/knowledge/KnowledgeRecorded.test.tsx (the section, vitest)
  frontend/src/pages/KnowledgePage.status.test.tsx             (the status panel on the page, vitest)

The controls remove one guard each: the session-or-bearer refusal, the estate for
an administrator session only (never a root bearer, never an administrator's
bearer), the bearer's own principal (never its Account's, never an Agent's parent
Connector's), the bearer's resolved chain, the knowledge-sources ceiling on the
own source list (review round 1, B1), the resolved
Account of a session, the Account's own subtree for a session of a parentless
Account and never for a credential or a parented session (owner ruling E563),
the subtree's own guards (its start at the given parentless Account, its depth,
its principal kinds (owner ruling E577), the history of a disabled or terminated
principal (owner ruling E575), and the kind half of the parentless-Account test,
all in the module the Sources tab's per-source line shares), the administrator role question, the caller's own source
set, the services:read ceiling, the own filter of each of the three
statements, the start and the end (the moment of the read) of each statement's
window, the UTC midnight start of the window, the refusal outside the share, the null share, the aggregate-only select
list, and, in the panel, the read only on opening, the audience as the core
answered, the refusal outside the share in words, the refusal of the read, the
null share and the refusal-only source in words, the floored percentage and the
named window.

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
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/knowledge-statistics-mutations.py --output-dir /tmp/knowledge-statistics-drill
  python3 scripts/knowledge-statistics-mutations.py --describe   # checks every anchor, no database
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
SUITES = ['src/__tests__/knowledgeStatisticsLive.test.ts', 'src/__tests__/knowledgeStatistics.test.ts',
          'src/__tests__/knowledgeStatisticsPlanes.test.ts']
FRONTEND_SUITES = ['src/components/knowledge/KnowledgeRecorded.test.tsx', 'src/pages/KnowledgePage.status.test.tsx']
ROUTE = 'backend/src/routes/knowledgeStatistics.ts'
SERVICE = 'backend/src/services/KnowledgeStatistics.ts'
# The own arms, the session's arm and the Account's subtree walk: one module, shared with the
# Sources tab's per-source status read (owner ruling E574); a control here edits both reads.
OWN = 'backend/src/services/KnowledgeOwnAudience.ts'
SCOPES = 'backend/src/utils/scopeMap.ts'
MODEL = 'frontend/src/components/knowledge/knowledgeStatistics.ts'
SECTION = 'frontend/src/components/knowledge/KnowledgeRecorded.tsx'

# The declared tests, by their full names (describe titles then test title, as the runners report them).
T01 = '(A) aggregates only selects only a day or a source id, a class and a count, in every statement and every arm'
T02 = '(D) queries per UTC day counts a search a minute inside the first midnight on that day, and not one a minute before it'
T03 = '(D) queries per day lists the seven UTC days ending today, zero-filled, from midnight UTC six days ago'
T04 = '(D) queries per day starts the window at midnight UTC of the sixth day before today, whatever the hour'
T05 = '(E) the estate figures an administrator reads counts each stored search inside the window once on its UTC day, whatever it fanned out to'
T06 = "(E) the estate figures an administrator reads folds every caller's rows of a source into the design classes, with the share reached outside the refusals"
T07 = '(F) every statement bounds the gets per source by the moment of the read in every arm, so a future-dated row counts nowhere'
T08 = '(F) every statement bounds the gets per source by the window start in every arm'
T09 = '(F) every statement bounds the queries per day by the moment of the read in every arm, so a future-dated row counts nowhere'
T10 = '(F) every statement bounds the queries per day by the window start in every arm'
T11 = '(F) every statement bounds the searches per source by the moment of the read in every arm, so a future-dated row counts nowhere'
T12 = '(F) every statement bounds the searches per source by the window start in every arm'
T13 = "(F) every statement filters the gets per source by the caller's own principal in the principal arm, and never in the estate"
T14 = "(F) every statement filters the queries per day by the caller's own principal in the principal arm, and never in the estate"
T15 = "(F) every statement filters the searches per source by the caller's own principal in the principal arm, and never in the estate"
T16 = '(G) the audience gate a root bearer never reads the estate: only the rows of its OWN principal, over its own queryable set'
T17 = "(G) the audience gate an administrator's Connector never reads the estate: only the rows of its OWN principal, over its own queryable set"
T18 = "(G) the audience gate an editor's Connector never reads the estate: only the rows of its OWN principal, over its own queryable set"
T19 = '(G) the audience gate lets NO request parameter, header or body choose the arm or the principal'
T20 = "(G) the audience gate reads the session's OWN Account subtree for any other session (E563), over its own queryable set"
T21 = '(G) the audience gate refuses a bearer whose chain did not resolve before any read'
T22 = '(G) the audience gate refuses a session with no resolved principal before any read'
T23 = '(G) the audience gate refuses the legacy API key before any read'
T24 = '(G) the audience gate refuses the reports key before any read'
T25 = "(G) the gates gives an administrator's Connector and a root bearer only their OWN principal's rows, never the estate"
T26 = '(G) the gates refuses a Connector without services:read at the route ceiling, before the handler'
T27 = '(G) the gates refuses the legacy API key with the act code'
T28 = '(K) the own source list needs the knowledge-sources ceiling (review round 1, B1) a Connector holding services:read only gets its own queries per day and NO source, and its source list is never read'
T29 = '(K) the own source list needs the knowledge-sources ceiling (review round 1, B1) a session without knowledge-contents:read gets its own queries per day and NO source, and its source list is never read'
T30 = '(K) the own source list needs the knowledge-sources ceiling (review round 1, B1) gives a services:read-only Connector its own queries per day and NO source, as its own source list refuses it'
T31 = '(K) the own source list needs the knowledge-sources ceiling (review round 1, B1) the same caller with knowledge-contents:read lists its own sources'
T32 = '(M) REST, the CLI token and the MCP tool agree (E537) gives a Connector the same own figures over REST and through relayhall_knowledge_statistics_get'
T33 = "(M) REST, the CLI token and the MCP tool agree (E537) never gives an administrator's Connector the estate over MCP, while the administrator's session reads it"
T34 = '(M) REST, the CLI token and the MCP tool agree (E537) refuses a Connector without services:read over MCP as REST does, and an argument that could choose an audience'
T35 = "(N) a source outside the caller's own set is absent from its answer, while an administrator and the Account that may read it see it"
T36 = "(N) a source outside the caller's set never appears and its id is never sent to the database, even if a row names it"
T37 = "(O) every other caller reads its OWN rows only Account A and Account B each read only their own and their own Connectors' and Agents' figures (E563), over their own sources"
T38 = "(O) every other caller reads its OWN rows only a SECOND Account's searches never change an Account's figures, while the estate's move"
T39 = "(O) every other caller reads its OWN rows only gives a Connector its own principal's rows only, while its Account's view counts them (E563)"
T40 = '(O) every other caller reads its OWN rows only no request parameter widens the read'
T41 = "(R) an Agent reads its own rows only (review round 1, M2) gives an Agent its own figures, never its parent Connector's, and the Connector never the Agent's"
T42 = '(R) the share reached a source that only refused the caller has no share, and its refusals are counted on their own'
T43 = '(R) the share reached is null, never zero, when nothing was dialled; zero only when every dialled request failed'
T44 = '(R) the share reached is reached over reached plus source failures, searches and gets together; a refusal is never in it'
T45 = 'the recorded figures a failed read is an error with Retry, never a table of zeros, and Retry reads again'
T46 = 'the recorded figures a refused read says the figures are not available, with no Retry'
T47 = 'the recorded figures reads nothing until the viewer opens them, then reads the statistics once'
T48 = "the recorded figures says whose searches the figures count exactly as the core answered: the viewer's own, or every caller's"
T49 = 'the recorded figures shows each source the core listed with its share reached, a refusal apart, and no share for a source nobody asked'
T50 = 'the recorded figures shows the queries per UTC day, with the total in the caption'
T51 = 'the status panel on the Knowledge page it is fed by the list and the searches the caller ran, and makes no request of its own'
T52 = 'the status panel on the Knowledge page the recorded figures (F14-3c) are read only when opened, once, and sit inside the panel'
T53 = 'the words a share is never shown for a source nothing was dialled at, and a source that only failed reads 0%'
T54 = 'the words the percentage is floored, so a source that failed once never reads 100%'
# Owner ruling E563: an Account's own view counts its own Connectors and Agents.
T55 = '(G) the audience gate reads only its own principal for a session that resolved to a parented principal, never a subtree'
T56 = "(F) every statement filters the queries per day by the Account's own subtree in the account arm (E563)"
T57 = "(F) every statement filters the searches per source by the Account's own subtree in the account arm (E563)"
T58 = "(F) every statement filters the gets per source by the Account's own subtree in the account arm (E563)"
T59 = '(S) the Account subtree (owner ruling E563) starts only at the given principal, only when it is parentless, and walks down by parent to the chain depth'
T60 = "(O) every other caller reads its OWN rows only never counts another Account's Connector in an Account's view, while that Account's own view does"
T61 = "(S) an Account's view counts its own Connectors and Agents (owner ruling E563) moves an Account's view with each search by its Connector, its Connector's Agent and its own Agent, and each principal's own by one"
T62 = "(S) an Account's view counts its own Connectors and Agents (owner ruling E563) reads the same subtree through the CLI login as on the dashboard"
T63 = "(S) an Account's view counts its own Connectors and Agents (owner ruling E563) starts the walk only at a parentless Account: a Connector named as the Account reads nothing"
# Owner rulings E575 (history stays), E577 (Connectors and Agents only, by principal kind) and the
# kind half of the parentless-Account test (E563 review, M3).
T64 = '(G) the audience gate reads only its own principal for a parentless session principal that is not an Account (a Group), never a subtree'
T65 = "(S) an Account's view counts its own Connectors and Agents (owner ruling E563) counts only the Account's Connectors and Agents: never a person's row under it, always a disabled marked Connector's (E577, E575)"
T66 = "(S) an Account's view counts its own Connectors and Agents (owner ruling E563) keeps a disabled Agent's and a terminated Connector's past searches in the Account's view (E575)"
# E583 (round 1): the status panel keeps its state when Source status collapses,
# and the recorded figures are read once, so a read on mount reddens it too.
T67 = ('the status panel on the Knowledge page collapsing Source status keeps its state: '
       'the recorded figures stay and are not read again (E583)')
# Owner ruling E612 (slice KA-1): the administrator bearer.
T68 = "(P) every plane applies the audience rule identically (owner ruling E537) refuses the legacy API key alike, before any read"
T69 = "(P) every plane applies the audience rule identically (owner ruling E537) an administrator: the dashboard and the CLI login read the estate; the Account's bearer (MCP, the CLI token) only its own rows"
T70 = "(P) every plane applies the audience rule identically (owner ruling E537) an administrator's Main (owner ruling E612) reads the estate exactly as her session does; her other Connector does not"
T71 = "(P) every plane applies the audience rule identically (owner ruling E537) a person with no standing: the dashboard and the CLI read the Account's subtree (E563), its bearer its own principal's, over the same source set"
T72 = "(P) every plane applies the audience rule identically (owner ruling E537) the MCP tool composes exactly this route and declares the scope the route ceiling enforces on every plane"

# (name, file, anchor, replacement, the exact set of tests that must fail)
CONTROLS = [
    # --- the audience gate ---
    ('give a root credential the estate', ROUTE,
     "  if (isLoginSessionKind(req.authMethod)) {\n    if (req.scopes?.includes(ROOT_SCOPE))",
     "  if (req.scopes?.includes(ROOT_SCOPE)) return { ok: true, audience: { kind: 'estate' } };\n"
     "  if (isLoginSessionKind(req.authMethod)) {\n    if (req.scopes?.includes(ROOT_SCOPE))",
     {T16, T23, T24, T25, T68}),
    ("give an administrator's bearer the estate", ROUTE,
     "    const own = req.principal?.id;",
     "    if (req.principal?.role === 'admin') return { ok: true, audience: { kind: 'estate' } };\n    const own = req.principal?.id;",
     {T16, T17, T21, T69}),
    ("count a bearer's Account rows instead of its own", ROUTE,
     "    return { ok: true, audience: { kind: 'principal', principalId: String(own) } };",
     "    return { ok: true, audience: { kind: 'principal', principalId: String(knowledgeAccountPrincipalId(req)) } };",
     {T17, T18, T25, T30, T39, T41, T60, T61, T69, T70, T71}),
    ("count an Agent's parent Connector's rows", ROUTE,
     "    return { ok: true, audience: { kind: 'principal', principalId: String(own) } };",
     "    return { ok: true, audience: { kind: 'principal', principalId: String((req.principal as { kind?: string; parentPrincipalId?: string } | undefined)?.kind === 'agent'"
     " ? (req.principal as { parentPrincipalId?: string }).parentPrincipalId ?? own : own) } };",
     {T41, T61}),
    ("give a bearer its Account's subtree", ROUTE,
     "    return { ok: true, audience: { kind: 'principal', principalId: String(own) } };",
     "    return { ok: true, audience: { kind: 'account', accountId: String(knowledgeAccountPrincipalId(req)) } };",
     {T16, T17, T18, T30, T39, T41, T61, T69, T70, T71}),
    ("drop the Account subtree of a session", OWN,
     "  if (isTopLevelAccount(principal)) return { kind: 'account', accountId: String(principal.id) };",
     "  if (isTopLevelAccount(principal) && Date.now() < 0) return { kind: 'account', accountId: String(principal.id) };",
     {T20, T37, T39, T60, T61, T65, T71}),
    ('give a session of a parented principal a subtree', OWN,
     "  return Boolean(principal) && principal!.parentPrincipalId === null && ['human', 'service'].includes(String(principal!.kind));",
     "  return Boolean(principal);",
     {T55, T64}),
    ('give a parentless principal that is not an Account a subtree', OWN,
     "  return Boolean(principal) && principal!.parentPrincipalId === null && ['human', 'service'].includes(String(principal!.kind));",
     "  return Boolean(principal) && principal!.parentPrincipalId === null;",
     {T64}),
    ("drop the bearer's resolved chain", ROUTE,
     "    if (!own || !knowledgeAccountPrincipalId(req)) return PRINCIPAL_REFUSAL;",
     "    if (!own || (!knowledgeAccountPrincipalId(req) && Date.now() < 0)) return PRINCIPAL_REFUSAL;",
     {T21}),
    ('admit the legacy API key to the estate', ROUTE,
     "  return administrator as Refusal;\n}",
     "  return { ok: true, audience: { kind: 'estate' } };\n}",
     {T23, T24, T27, T68}),
    ('drop the administrator role question', ROUTE,
     "    if (administrator.ok) return { ok: true, audience: { kind: 'estate' } };",
     "    if (administrator.ok || req.principal?.id) return { ok: true, audience: { kind: 'estate' } };",
     {T19, T20, T29, T35, T36, T37, T38, T39, T40, T55, T60, T64, T65, T71}),
    ('read the estate for a session with no Account', ROUTE,
     "    if (!accountId) return PRINCIPAL_REFUSAL;",
     "    if (!accountId) return { ok: true, audience: { kind: 'estate' } };",
     {T22}),
    ('list the administrator set for every caller', ROUTE,
     "      : (mayListOwnSources(req) ? await listQueryableSources(req) : []);",
     "      : (mayListOwnSources(req) ? await (Date.now() < 0 ? listQueryableSources(req) : knowledgeSourceService.listKnowledgeCapableSources()) : []);",
     {T16, T17, T18, T20, T31, T35, T36, T69, T71}),
    ('list the own sources without the knowledge-sources ceiling', ROUTE,
     "      : (mayListOwnSources(req) ? await listQueryableSources(req) : []);",
     "      : await listQueryableSources(req);",
     {T28, T29, T30}),
    ('drop the services:read ceiling', SCOPES,
     "  { pattern: /^\\/knowledge-source-statistics$/, methods: ['GET'], scope: 'services:read' },",
     "  { pattern: /^\\/knowledge-source-statistics$/, methods: ['GET'], scope: 'authenticated' },",
     {T26, T34, T72}),
    # --- the figures ---
    ('drop the own filter from the queries per day', SERVICE,
     "${callerFilterSql(arm, 'a.caller_principal_id', '$3')}",
     "${arm === 'estate' ? '' : '\\n   AND $3::text IS NOT NULL'}",
     {T14, T16, T17, T18, T20, T25, T30, T37, T38, T39, T41, T55, T56, T60, T61, T63, T64, T65, T69, T70, T71}),
    ('drop the own filter from the searches per source', SERVICE,
     "${callerFilterSql(arm, 'a.caller_principal_id', '$4')}",
     "${arm === 'estate' ? '' : '\\n   AND $4::text IS NOT NULL'}",
     {T15, T16, T17, T18, T20, T25, T37, T38, T39, T41, T55, T57, T60, T63, T64, T65}),
    ('drop the own filter from the gets per source', SERVICE,
     "${callerFilterSql(arm, 'caller_principal_id', '$4')}",
     "${arm === 'estate' ? '' : '\\n   AND $4::text IS NOT NULL'}",
     {T13, T16, T17, T18, T20, T25, T37, T38, T39, T41, T55, T58, T63, T64}),
    ('count only the Account itself, not its subtree', OWN,
     "  if (arm === 'account') return `\\n   AND ${column} IN (${accountSubtreeSql(param)})`;",
     "  if (arm === 'account') return `\\n   AND ${column} = ${param}`;",
     {T20, T37, T39, T56, T57, T58, T60, T61, T63, T65, T71}),
    ('widen the subtree to every Account', OWN,
     "WHERE p.id = ${param} AND p.parent_principal_id IS NULL",
     "WHERE p.parent_principal_id IS NULL AND ${param}::uuid IS NOT NULL",
     {T37, T38, T39, T59, T60, T63}),
    ('start the subtree below an Account', OWN,
     "WHERE p.id = ${param} AND p.parent_principal_id IS NULL",
     "WHERE p.id = ${param}",
     {T59, T63}),
    ("cut the subtree above a Connector's Agents", OWN,
     "WHERE s.depth < ${ACCOUNT_SUBTREE_DEPTH}",
     "WHERE s.depth < ${ACCOUNT_SUBTREE_DEPTH - 1}",
     {T37, T39, T59, T61}),
    ('walk every principal kind under an Account', OWN,
     "\n        AND c.kind IN (${ACCOUNT_CHAIN_KINDS.map((kind) => `'${kind}'`).join(', ')})",
     "",
     {T59, T65}),
    ("drop a disabled or terminated principal's history from the Account's view", OWN,
     "        AND c.kind IN (",
     "        AND c.status = 'active' AND c.kind IN (",
     {T65, T66}),
    ('drop the window start from the queries per day', SERVICE,
     " WHERE a.occurred_at >= $1\n   AND a.occurred_at <= $2${callerFilterSql",
     " WHERE $1::timestamptz IS NOT NULL\n   AND a.occurred_at <= $2${callerFilterSql",
     {T10}),
    ('drop the window start from the searches per source', SERVICE,
     " WHERE a.occurred_at >= $1\n   AND a.occurred_at <= $2\n   AND lower(",
     " WHERE $1::timestamptz IS NOT NULL\n   AND a.occurred_at <= $2\n   AND lower(",
     {T06, T12, T37}),
    ('drop the window start from the gets per source', SERVICE,
     " WHERE occurred_at >= $1\n   AND occurred_at <= $2\n   AND source_id",
     " WHERE $1::timestamptz IS NOT NULL\n   AND occurred_at <= $2\n   AND source_id",
     {T06, T08, T37}),
    ('count future-dated searches per day', SERVICE,
     "   AND a.occurred_at <= $2${callerFilterSql",
     "   AND $2::timestamptz IS NOT NULL${callerFilterSql",
     {T09}),
    ('count future-dated searches per source', SERVICE,
     "   AND a.occurred_at <= $2\n   AND lower(",
     "   AND $2::timestamptz IS NOT NULL\n   AND lower(",
     {T06, T11, T37}),
    ('count future-dated gets per source', SERVICE,
     "   AND occurred_at <= $2\n   AND source_id",
     "   AND $2::timestamptz IS NOT NULL\n   AND source_id",
     {T06, T07, T37}),
    ('start the window seven rolling days ago, not at midnight UTC', SERVICE,
     "  return new Date(today - (STATISTICS_WINDOW_DAYS - 1) * DAY_MS);",
     "  return new Date(now.getTime() - STATISTICS_WINDOW_DAYS * DAY_MS + today * 0);",
     {T02, T03, T04, T05, T06, T25, T28, T29, T30, T32, T33, T37, T38, T39, T41, T60, T61, T62, T65, T66, T69, T70, T71}),
    ('count a refusal in the share', SERVICE,
     "      shareReached: shareReached(figures.reached, figures.sourceFailure),",
     "      shareReached: shareReached(figures.reached, { searches: figures.sourceFailure.searches + figures.refusedForCaller.searches,"
     " gets: figures.sourceFailure.gets + figures.refusedForCaller.gets }),",
     {T06, T37, T42, T44}),
    ('answer a zero share for a source nobody asked', SERVICE,
     "  if (dialled === 0) return null;",
     "  if (dialled === 0) return 0;",
     {T42, T43, T63}),
    ('select a row field beside the aggregates', SERVICE,
     "count(*)::int AS n\n  FROM knowledge_get_audit",
     "count(*)::int AS n, max(ref_sha256) AS ref\n  FROM knowledge_get_audit",
     {T01}),
    # --- the panel ---
    ('read the figures before the viewer opens them', SECTION,
     "  const [state, setState] = useState<State>({ kind: 'idle' });",
     "  const [state, setState] = useState<State>(() => { void loadRecordedFigures(); return { kind: 'idle' }; });",
     {T45, T46, T47, T48, T49, T50, T51, T52, T67}),
    ('decide the audience in the page', SECTION,
     "{audienceText(figures.audience)}",
     "{audienceText('estate')}",
     {T48}),
    ('leave the window unnamed', SECTION,
     "{figures.recordedBy} {RECORDED_WINDOW_TEXT}</p>",
     "{figures.recordedBy} Days are in UTC.</p>",
     {T50}),
    ('count a refusal in the share in words', MODEL,
     "  const dialled = reached + total(row.sourceFailure);",
     "  const dialled = reached + total(row.sourceFailure) + total(row.refusedForCaller);",
     {T49}),
    ('treat a refused read as a failed one', MODEL,
     "  if (response.status === 401 || response.status === 403) return { ok: false, reason: 'unavailable' };\n",
     "",
     {T46}),
    ('show a share for a source nobody asked', MODEL,
     "  if (row.shareReached === null || dialled === 0) {",
     "  if (row.shareReached === null && Date.now() < 0) {",
     {T49, T53}),
    ('call a source that only refused unasked', MODEL,
     "    return total(row.refusedForCaller) ? 'No answered or failed requests in 7 days.' : 'Not asked in 7 days.';",
     "    return 'Not asked in 7 days.';",
     {T53}),
    ('round the share to the nearest percent', MODEL,
     "  const percent = Math.floor((reached * 100) / dialled);",
     "  const percent = Math.round((reached * 100) / dialled);",
     {T54}),
    # --- the administrator bearer (owner ruling E612, slice KA-1) ---
    ("never give an administrator bearer the estate figures", ROUTE,
     "    if ((await administratorBearerOf(req)).ok) return { ok: true, audience: { kind: 'estate' } };",
     "    if ((await administratorBearerOf(req)).ok && Date.now() < 0) return { ok: true, audience: { kind: 'estate' } };",
     {T70}),
    ("give every bearer the estate figures", ROUTE,
     "    if ((await administratorBearerOf(req)).ok) return { ok: true, audience: { kind: 'estate' } };",
     "    if ((await administratorBearerOf(req)).ok || Date.now() > 0) return { ok: true, audience: { kind: 'estate' } };",
     {T16, T17, T18, T25, T28, T30, T31, T32, T33, T39, T41, T61, T69, T70, T71}),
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
    return name, f'{name}_kstdrill_template', f'{name}_kstdrill_original'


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
    args = parser.parse_args()

    for _, path, anchor, replacement, _ in CONTROLS:
        once((ROOT / path).read_text(encoding='utf-8'), anchor, replacement)
    sets = [frozenset(c[4]) for c in CONTROLS]
    if len(set(sets)) != len(sets):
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
    copy = Path(tempfile.mkdtemp(prefix='knowledge-statistics-drill-'))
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
