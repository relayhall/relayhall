#!/usr/bin/env python3
"""Mutation drill for the Knowledge Sources tab (F14 line 3, slice F14-3a, design
ratified as E497).

Each control below edits ONE literal anchor in a disposable copy of the tree and
runs the slice's suites, the live one against a REAL disposable PostgreSQL
through the production routers:

  backend/src/__tests__/knowledgeSourcePagesLive.test.ts     (several Accounts, stored audit rows, router)
  backend/src/__tests__/knowledgeSourcePages.test.ts         (the gates and the aggregate-only rule, no database)
  backend/src/__tests__/knowledgeSourcePagesPlanes.test.ts   (every plane, the MCP tool's handler included, no database)
  frontend/src/components/knowledge/KnowledgeSources.test.tsx (the tab, vitest)
  frontend/src/pages/KnowledgePage.tabs.test.tsx              (the page's tablist, vitest)

The controls remove one guard each: the login-session guard, the administrator
role question, the own-Account filter of the search figures and of the get
figures, the seven-day window, the class of an answer with dropped invalid
results, the class of a source refusal, the not-dialled get outcome, the
registration origin, the secret-free body, the identical 404, the aggregate-only
select list, the own principal chain of an Account's session (owner rulings E574,
E575, E577: the chain at all, only for a parentless Account, the chain's start, its
depth, its principal kinds and the history of a disabled or terminated principal,
all in the module the recorded figures share), the status read of an rh_ bearer (owner ruling E548: its own
principal's rows only, its chain resolved, its own source list readable, its own point read, the services:read
ceiling, the MCP tool's source argument and its refusal of a missing one), and, in the page, the fallback for a person who is not an
administrator, the plugin health check and the tabpanel label.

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
    python3 scripts/knowledge-source-pages-mutations.py --output-dir /tmp/knowledge-source-pages-drill
  python3 scripts/knowledge-source-pages-mutations.py --describe   # checks every anchor, no database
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
SUITES = ['src/__tests__/knowledgeSourcePagesLive.test.ts', 'src/__tests__/knowledgeSourcePages.test.ts',
          'src/__tests__/knowledgeSourcePagesPlanes.test.ts',
          'src/__tests__/administratorBearer.test.ts']
FRONTEND_SUITES = ['src/components/knowledge/KnowledgeSources.test.tsx', 'src/pages/KnowledgePage.tabs.test.tsx']
ROUTES = 'backend/src/routes/knowledgeSourcePages.ts'
STATUS = 'backend/src/services/KnowledgeSourceStatus.ts'
SCOPES = 'backend/src/utils/scopeMap.ts'
REGISTRY = 'backend/src/mcp/registry.ts'
# Owner ruling E612 (slice KA-1): the administrator-bearer rule and the registration reads' gate.
ADMIN_SESSION = 'backend/src/utils/administratorSession.ts'
REGISTRATIONS = 'backend/src/routes/knowledgeSourceRegistrations.ts'
# The own arms, the session's arm and the Account's subtree walk: one module, shared with the
# recorded figures (owner rulings E574, E563); a control here edits both reads.
OWN = 'backend/src/services/KnowledgeOwnAudience.ts'
ADMINISTRATION = 'backend/src/services/KnowledgeSourceAdministration.ts'
MODEL = 'frontend/src/components/knowledge/knowledgeSources.ts'
PAGE = 'frontend/src/pages/KnowledgePage.tsx'
TAB = 'frontend/src/components/knowledge/KnowledgeSources.tsx'

# The declared tests, by their full names (describe titles then test title, as the runners report them).
T01 = '(A) aggregates only selects, in both SQL statements and both arms, only a class, a count and a maximum time'
T02 = '(B)(O) the list carries reference NAMES and booleans, never a secret, and says how each source was registered marks the origin: through Services, by hand, built in; the registration state only where a row exists'
T03 = '(B)(O) the list carries reference NAMES and booleans, never a secret, and says how each source was registered scans the whole body for the seeded channel bearer and the delivery secret'
T04 = '(C) the outcome classes of the design classes the outcomes by the design table, in the SQL the endpoint runs'
T05 = '(G) the administration list is a root or administrator LOGIN-SESSION read refuses a login session with no resolved principal'
T06 = '(G) the administration list is a root or administrator LOGIN-SESSION read refuses a root bearer with the act code and reads nothing'
T07 = '(G) the administration list is a root or administrator LOGIN-SESSION read refuses an editor session with the act code and reads nothing'
T08 = '(G) the administration list is a root or administrator LOGIN-SESSION read refuses the legacy API key with the act code and reads nothing'
T09 = '(G) the gates a non-administrator session is refused the administration list'
T10 = '(G) the gates a root bearer is refused on the administration list'
T11 = '(G) the gates the legacy API key is refused on the administration list'
T12 = '(I) the own get figures use the existing (source_id, occurred_at DESC) index plans an index scan on idx_knowledge_get_audit_source with the caller as a filter'
T13 = '(L) the administration list marks the hand-registered source, shows the registered one with its state, and carries no secret'
T14 = '(N) a source the viewer may not address answers one 404 answers the byte-identical body for a hidden, an unknown and a malformed id (own arm)'
T15 = '(N) a source the viewer may not address answers one 404 answers the same 404 for an unknown or malformed id on the estate arm'
T16 = '(N) a source the viewer may not address answers one 404 is byte-identical for a hidden, an unknown and a malformed id'
T17 = '(O) a non-administrator session reads its OWN rows only Account A and Account B each see only their own figures'
T18 = "(O) a non-administrator session reads its OWN rows only a SECOND Account's searches never change an Account's figures, while the estate figures move"
T19 = '(O) a non-administrator session reads its OWN rows only no request parameter widens the read'
T20 = '(S) the estate figures an administrator reads counts an answer whose invalid results were dropped as a source failure, never as reached'
T21 = '(S) the estate figures an administrator reads cuts the GET figures at seven days: the row at 169 hours is outside, the one at 167 hours inside'
T22 = '(S) the estate figures an administrator reads cuts the SEARCH figures at seven days: the eight-day-old answered search is outside'
T23 = '(S) the estate figures an administrator reads dates each class by its newest row, and leaves a class with no row at null'
T24 = '(S) the estate figures an administrator reads does not count a get the core never dialled (not authorised) in any class'
T25 = '(S) the estate figures an administrator reads folds the stored rows into the design classes, inside the seven-day window only'
T26 = '(S) the estate figures an administrator reads reads a source no selector of the administrator covers (the hidden one) and lets the same source 404 for an outsider'
T27 = '(S) the status gate and its two audiences lets NO request parameter, header or body choose the arm or the Account'
T28 = "(S) the status gate and its two audiences reads only the viewer's OWN rows for any other session: the SQL carries the session's Account"
T29 = '(S) the status gate and its two audiences refuses a non-administrator session with no resolved principal rather than reading the estate'
T30 = '(S) the status gate and its two audiences refuses a root bearer whose principal chain does not resolve (E548), whatever the id, before any read'
T31 = '(S) the status gate and its two audiences refuses the legacy API key, whatever the id'
T32 = 'a list that cannot be read is an error with Retry, never an empty list'
T33 = 'a person who is not an administrator sees their own sources, their own figures, and none of the owner-plane fields'
T34 = 'a source without an installed plugin says its settings are managed by its installer; with one, it links to the plugin settings page'
T35 = 'a status read the viewer may not make says "not available", and a failed one offers Retry'
T36 = 'an administrator sees a hand-registered source marked as such, with its settings as NAMES, and the page never reads GET /services'
T37 = "an administrator's registered source shows the registration state with the fingerprint caveat"
T38 = 'no recorded activity says so and shows "none in 7 days", never a zero outage'
T39 = 'opening Sources lists the source; going back leaves the typed query and the search page as they were'
T40 = 'pluginSettingsLink matches by slug, needs a healthy v1 plugin with a deployment page, and never invents a link'
T41 = 'reachability reads in words: successes, failures, and a refusal that is never called an outage'
T42 = 'the built-in board source shows no endpoint and no credential'
# F14-3b: the page's Access tab is labelled by the same tab id rule, so the wrong-tab label reddens it too.
T43 = 'a Project owner gets an Access tab once the core says so, and it lists their Project'
# F14 D-5: the page's Notes tab also asserts its tabpanel's aria-labelledby attribute.
T_D5_NOTES_TAB = 'the Notes tab appears only when a queryable source declares notes support, reads nothing until opened, and shares the reader (F14 ?3.6, notes design ?6 N9, D-5)'
# Owner rulings E574 (the per-source line follows E563), E575 (history stays) and E577 (Connectors and
# Agents only, by principal kind); the kind half of the parentless-Account test (E563 review, M3).
T44 = "(S) the status gate and its two audiences reads a parentless Account's OWN principal chain (E574): the SQL walks the Account's own subtree, with the session's Account bound"
T45 = '(S) the status gate and its two audiences reads only its own principal for a session that resolved to a parented principal, never a subtree'
T46 = '(S) the status gate and its two audiences reads only its own principal for a parentless session principal that is not an Account (a Group), never a subtree'
T47 = '(S) the status gate and its two audiences walks the SAME subtree as the recorded figures: one shared helper, never a copy'
T48 = "(I) the own get figures use the existing (source_id, occurred_at DESC) index plans the Account arm's get figures on the same index, with the subtree as a bounded walk (E574)"
T49 = "(E) an Account's line counts its own Connectors and Agents (owner rulings E574, E575) moves an Account's line with each search and read by its Connector, its Connector's Agent and its own Agent"
T50 = "(E) an Account's line counts its own Connectors and Agents (owner rulings E574, E575) gives a session of a Connector and of an Agent only its own principal's rows, never its Account's, parent's or sibling's"
T51 = "(E) an Account's line counts its own Connectors and Agents (owner rulings E574, E575) never counts another Account's Connector in an Account's line, while that Account's own line does"
T52 = "(E) an Account's line counts its own Connectors and Agents (owner rulings E574, E575) reads the same line through the CLI login as on the dashboard"
# D1-d (owner ruling E500): the Knowledge page shows a pinned source's one certificate.
T_D1D_PINNED = 'a pinned source (D1-d) shows the one certificate the board trusts at each connection'
# Owner ruling E622 (K-C8 option A): the viewer's "Sources I can use" tests of the page's vitest suite.
T_KA4_WHY = 'a person who is not an administrator sees "Sources I can use", each with why: a grant, a selector, compartments, root or administrator'
T_KA4_REQUEST = "Request access opens the existing Request-a-change dialog on that one source's compartment"
T_KA4_EMPTY = 'an empty set names nothing and offers Request access for the read grant on a knowledge Service'
# KA-4 part C (E622, E635): the viewer's "Request a new source", absent for an administrator.
T_KA4C_NEW_SOURCE = 'KA-4 part C: a viewer may ask for a new source in words; an administrator registers instead'
T_KA4_ADMIN = "an administrator's cards carry no why and no Request access: theirs is the administrator list"
# Owner ruling E543: the built-in default knowledge connector's card on the tab (an administrator's list, and never a viewer's).
T_DKC_FRESH = 'a fresh install: the RelayBrain card follows the board source, with the six steps, the host-only two marked, and the set-up link'
T_DKC_PLUGIN = "the RelayBrain card links to the standalone plugin's settings when it is installed, and warns of an entry placed too early"
T_DKC_SERVICES = 'once RelayBrain is registered through Services: no placeholder card, its own card carries the badge'
T_DKC_BY_HAND = 'once RelayBrain is registered by hand: no placeholder card, its own card carries the badge'
T_DKC_VIEWER = 'a person who is not an administrator never sees the default connector card'
T_D1D_ADMIN_TRUST = '(L) the administration list reports a pinned registered source as pinned, with its pinned fingerprint (D1-d)'
T53 = "(E) an Account's line counts its own Connectors and Agents (owner rulings E574, E575) keeps a disabled Agent's and a terminated Connector's past searches in the Account's line (E575)"
T54 = "(E) an Account's line counts its own Connectors and Agents (owner rulings E574, E575) counts only the Account's Connectors and Agents: never a person's row under it, always a disabled marked Connector's (E577, E575)"

# Owner ruling E548: the status read of an rh_ bearer (MCP, the CLI token) and the planes that carry it.
T55 = '(G) the gates the legacy API key is refused the status read, whatever the id'
T56 = "(G) the gates a root bearer never reads the estate on the status read (E548): its own rows or the concealed not-found"
T57 = "(G) the gates an administrator's Connector never reads the estate on the status read (E548): its own rows or the concealed not-found"
_M = '(M) the status read on MCP and the CLI token: a bearer reads its OWN rows, MCP is REST (E548, E537) '
T58 = _M + "the Connector's bearer reads only its OWN principal's rows, never its Account's; the Account's session reads both"
T59 = _M + 'the MCP tool, through the real ingress, returns the envelope REST returns to the same bearer'
T60 = _M + 'a source outside the set, an unknown id and a malformed id are ONE 404 on REST and ONE error on MCP'
T61 = _M + 'a bearer that may not READ its source list (no knowledge-contents:read) addresses no source: the same 404'
T62 = _M + 'a bearer without services:read is refused at the route ceiling, on REST and over MCP'
T63 = _M + 'the administration list and the registration reads answer the CLI login exactly as the session, and refuse every bearer'
T64 = '(S) the status gate and its two audiences refuses an Account bearer whose principal chain does not resolve (E548), whatever the id, before any read'
_P = '(P) the status line: the same audience rule on every plane (E548, E574, E537) '
T65 = _P + "a person: the dashboard and the CLI login read the Account's own chain; its bearer (MCP, the CLI token) its own principal's, and MCP is REST's envelope"
T66 = _P + "an administrator: the dashboard, the CLI login, her own credential and her Main read the estate (E612); her other Connector and a non-administrator's root bearer never do"
T67 = _P + "a bearer that is not an administrator bearer reads its OWN principal's rows only: never its Account's chain, never the estate"
T68 = _P + "conceals a source outside the viewer's set with one 404 on every plane: dashboard, CLI login, bearer and MCP alike"
T69 = _P + "a bearer's OWN authority decides at the point: a source it cannot GET at /services/{id} is the same 404"
T70 = _P + 'a bearer that may not READ its own source list (no knowledge-contents:read) addresses no source: the same 404, nothing listed'
T71 = _P + 'refuses a bearer whose chain does not resolve, and the legacy API key, before any read'
T72 = _P + 'lets no request parameter choose the arm: a bearer asking for the estate or another principal still reads its own rows'
T73 = _P + 'the MCP concise answer names the audience and the counts the route returned'
_S = '(S) the MCP surface composes exactly these routes, under real ceilings '
T74 = _S + 'the status line and the administrator list have a services:read ceiling in the scope map, as the status tool declares'
T75 = _S + "the status tool passes the id as typed, percent-encoded, so a malformed id meets the route's own 404"
_A = '(A) the administrator source list: administrators on every plane, on a session or an administrator credential (E548, E612) '
T76 = _A + "refuses every bearer that is not an administrator bearer (an administrator's other Connector, a non-administrator's root bearer, a reader's Connector: MCP's and the CLI token's plane) by the act's code, before any read"
T77 = _P + "a session that resolved to a Connector reads only its own principal's rows, never its Account's chain"
T78 = _A + 'a non-administrator session and its CLI login are refused alike'
T79 = _M + 'a Connector whose own objects are [] gets the same 404 on REST and over MCP for a source its Account reads'
T80 = _S + 'the status tool refuses a missing, empty or non-string source as a missing argument, before any call, never the root ceiling'
# Owner ruling E612 (slice KA-1): the administrator bearer.
T81 = "(refuse) who is never an administrator bearer a login session, the legacy API key and the reports key are never bearers here"
T83 = "(refuse) who is never an administrator bearer a credential without services:read (the route ceiling), whoever holds it"
T84 = "(refuse) who is never an administrator bearer does not read the store for a caller whose request already shows a non-administrator chain root (a shortcut)"
T86 = "(refuse) who is never an administrator bearer a chain whose acting link is not the presented principal"
T87 = "(refuse) who is never an administrator bearer a parentless SERVICE principal holding an administrator role, and a non-human chain root"
T88 = "(refuse) who is never an administrator bearer a agent Account: its own credential, its Main and its services:admin Connector are all refused"
T89 = "(refuse) who is never an administrator bearer a demoted Account: the live chain decides, not the role the request was authenticated with"
T90 = "(refuse) who is never an administrator bearer a editor Account: its own credential, its Main and its services:admin Connector are all refused"
T91 = "(refuse) who is never an administrator bearer a qa Account: its own credential, its Main and its services:admin Connector are all refused"
T92 = "(refuse) who is never an administrator bearer a reviewer Account: its own credential, its Main and its services:admin Connector are all refused"
T93 = "(refuse) who is never an administrator bearer a service Account: its own credential, its Main and its services:admin Connector are all refused"
T94 = "(refuse) who is never an administrator bearer a user Account: its own credential, its Main and its services:admin Connector are all refused"
T95 = "(refuse) who is never an administrator bearer a viewer Account: its own credential, its Main and its services:admin Connector are all refused"
T96 = "(pass) who is an administrator bearer an admin Account's own credential holding services:read (K-C13)"
T97 = "(pass) who is an administrator bearer an operator Account's own credential holding services:read (K-C13)"
T98 = "(pass) who is an administrator bearer an orchestrator Account's own credential holding services:read (K-C13)"
T99 = "(refuse) who is never an administrator bearer an Agent link anywhere in the live chain refuses, even when the request claims a Connector"
T100 = "(refuse) who is never an administrator bearer a Connector the live chain shows bound to a Task"
T101 = "(refuse) who is never an administrator bearer a chain whose links are not parent to child"
T102 = "(G) the gates an Account bearer is refused on the administration list"
T103 = "(R) the three registration reads: administrators on every plane, on a session or an administrator credential (E549, E612) refuses every bearer that is not an administrator bearer by the act code, read by read, before any read"
T104 = "(pass) who is an administrator bearer a services:admin Connector under an administrator's Connector (every link a Connector)"
T105 = "(pass) who is an administrator bearer an admin Account's Connector whose effective scopes carry services:admin (K-C4)"
T106 = "(pass) who is an administrator bearer an operator Account's Connector whose effective scopes carry services:admin (K-C4)"
T107 = "(pass) who is an administrator bearer an orchestrator Account's Connector whose effective scopes carry services:admin (K-C4)"
T108 = "(refuse) who is never an administrator bearer a withdrawn Main appointment (the Main revoked): the live chain decides"
T109 = "(refuse) who is never an administrator bearer an administrator's Connector that is neither its Main nor holds services:admin"
T110 = "(A) the administrator source list: administrators on every plane, on a session or an administrator credential (E548, E612) her own credential and her Main read the bytes her session reads, on REST and over MCP (E612)"
T111 = "(P) the status line: the same audience rule on every plane (E548, E574, E537) an administrator bearer addresses the administrator set as her session does: without knowledge-contents:read, and for a source her own list does not name (E612)"
T112 = "(R) the three registration reads: administrators on every plane, on a session or an administrator credential (E549, E612) her own credential and her Main read the bytes her session reads, read by read, on REST and over MCP (E612)"
T113 = "(R) the three registration reads: administrators on every plane, on a session or an administrator credential (E549, E612) the MCP return bundle refuses by name rather than hand over a placeholder issuer (no declared public API URL)"
T114 = "(pass) who is an administrator bearer an admin Account's appointed Main Connector (K-C4)"
T115 = "(pass) who is an administrator bearer an operator Account's appointed Main Connector (K-C4)"
T116 = "(pass) who is an administrator bearer an orchestrator Account's appointed Main Connector (K-C4)"
T117 = "(G) the administration list is a root or administrator LOGIN-SESSION read refuses an Account bearer with the act code and reads nothing"
T118 = "(S) the MCP surface composes exactly these routes, under real ceilings the MCP tools compose the administrator list and the three registration reads as GETs only: no write, no certificate replacement (E549, E612 K-C10)"
T119 = "(refuse) who is never an administrator bearer an inactive presented principal"
T120 = "(refuse) who is never an administrator bearer a legacy presented principal"
T121 = "(refuse) who is never an administrator bearer a disabled link: on the services:admin path, an Account credential and a Main"
T122 = "(refuse) who is never an administrator bearer a legacy link: on the services:admin path, an Account credential and a Main"
T123 = "(refuse) who is never an administrator bearer a chain the store reports not alive, or empty"
T124 = "(refuse) who is never an administrator bearer a chain that cannot be read"

# (name, file, anchor, replacement, the exact set of tests that must fail)
CONTROLS = [
    # --- the gates ---
    ('drop the login-session guard', ROUTES,
     "  if (!isLoginSessionKind(req.authMethod)) return administrator as Refusal;",
     "  if (!isLoginSessionKind(req.authMethod) && Date.now() < 0) return administrator as Refusal;",
     {T08, T11, T31, T71}),
    ('drop the administrator role question', ROUTES,
     "  if (!administrator.ok) return administrator;\n  return { ok: true, standing: 'administrator' };",
     "  return { ok: true, standing: 'administrator' };",
     {T07, T09, T14, T16, T17, T18, T19, T20, T24, T26, T27, T28, T29, T44, T45, T46, T49, T50, T51, T52, T53, T54, T58, T65, T68, T77, T78}),
    ('drop the resolved-principal requirement of the list', ROUTES,
     "  if (requirePrincipal && !req.principal?.id) return PRINCIPAL_REFUSAL;",
     "  if (requirePrincipal && !req.principal?.id && Date.now() < 0) return PRINCIPAL_REFUSAL;",
     {T05}),
    ('read the estate for every login session', ROUTES,
     "  return { ok: true, audience: sessionOwnAudience(req.principal!) };",
     "  return { ok: true, audience: Date.now() < 0 ? sessionOwnAudience(req.principal!) : { kind: 'estate' } };",
     {T14, T16, T17, T18, T19, T20, T24, T26, T27, T28, T44, T45, T46, T49, T50, T51, T52, T53, T54, T58, T65, T68, T77}),
    ('answer a hidden source with a different 404', ROUTES,
     "sendApiError(res, 404, NOT_FOUND.code, NOT_FOUND.message);",
     "sendApiError(res, 404, NOT_FOUND.code, `${NOT_FOUND.message}: ${id}`);",
     {T14, T15, T16, T60, T61, T68, T69, T70, T79}),
    # --- the figures ---
    ('drop the own-Account filter from the search figures', STATUS,
     "   AND e->>'sourceId' = $1${callerFilterSql(arm, 'a.caller_principal_id', '$3')}",
     "   AND e->>'sourceId' = $1${arm === 'estate' ? '' : '\\n   AND $3::text IS NOT NULL'}",
     {T17, T18, T20, T28, T44, T45, T47, T50, T51, T54, T58, T59, T65, T66, T67, T72, T73, T77}),
    ('drop the own-Account filter from the get figures', STATUS,
     "   AND occurred_at >= $2${callerFilterSql(arm, 'caller_principal_id', '$3')}",
     "   AND occurred_at >= $2${arm === 'estate' ? '' : '\\n   AND $3::text IS NOT NULL'}",
     {T12, T17, T18, T24, T28, T44, T45, T48, T50, T54, T58, T59, T67, T73}),
    ('drop the seven-day window from the search figures', STATUS,
     " WHERE a.occurred_at >= $2",
     " WHERE $2::timestamptz IS NOT NULL",
     {T17, T20, T22, T25}),
    ('drop the seven-day window from the get figures', STATUS,
     " WHERE source_id = $1\n   AND occurred_at >= $2",
     " WHERE source_id = $1\n   AND $2::timestamptz IS NOT NULL",
     {T17, T21, T24, T25}),
    ('leave an answer with dropped invalid results unclassed', STATUS,
     "         WHEN e->>'outcome' = 'answered' THEN 'sourceFailure'\n",
     "",
     {T04, T17, T20, T25}),
    ('count a source refusal as an outage', STATUS,
     "         WHEN e->>'outcome' = 'refusedBySource' THEN 'refusedForCaller'",
     "         WHEN e->>'outcome' = 'refusedBySource' THEN 'sourceFailure'",
     {T04, T17, T18, T20, T23, T25}),
    ('count a get nobody dialled as a failure', STATUS,
     "         WHEN outcome IN ('transport', 'source_response_invalid') THEN 'sourceFailure'",
     "         WHEN outcome IN ('transport', 'source_response_invalid', 'not_authorized') THEN 'sourceFailure'",
     {T04, T17, T24, T25}),
    # --- the own principal chain (E574, E575, E577), in the module both figure reads share ---
    ("drop the Account's own chain from a session", OWN,
     "  if (isTopLevelAccount(principal)) return { kind: 'account', accountId: String(principal.id) };",
     "  if (isTopLevelAccount(principal) && Date.now() < 0) return { kind: 'account', accountId: String(principal.id) };",
     {T44, T49, T51, T53, T54, T58, T65}),
    ('give a session of a parented principal a chain', OWN,
     "  return Boolean(principal) && principal!.parentPrincipalId === null && ['human', 'service'].includes(String(principal!.kind));",
     "  return Boolean(principal);",
     {T28, T45, T46, T50, T77}),
    ('give a parentless principal that is not an Account a chain', OWN,
     "  return Boolean(principal) && principal!.parentPrincipalId === null && ['human', 'service'].includes(String(principal!.kind));",
     "  return Boolean(principal) && principal!.parentPrincipalId === null;",
     {T46}),
    ("count only the Account itself, not its own chain", OWN,
     "  if (arm === 'account') return `\\n   AND ${column} IN (${accountSubtreeSql(param)})`;",
     "  if (arm === 'account') return `\\n   AND ${column} = ${param}`;",
     {T44, T47, T48, T49, T51, T53, T54, T58, T65}),
    ('widen the chain to every Account', OWN,
     "WHERE p.id = ${param} AND p.parent_principal_id IS NULL",
     "WHERE p.parent_principal_id IS NULL AND ${param}::uuid IS NOT NULL",
     {T17, T18, T20, T24, T51, T58}),
    ("cut the chain above a Connector's Agents", OWN,
     "WHERE s.depth < ${ACCOUNT_SUBTREE_DEPTH}",
     "WHERE s.depth < ${ACCOUNT_SUBTREE_DEPTH - 1}",
     {T49}),
    ('walk every principal kind under an Account', OWN,
     "\n        AND c.kind IN (${ACCOUNT_CHAIN_KINDS.map((kind) => `'${kind}'`).join(', ')})",
     "",
     {T54}),
    ("drop a disabled or terminated principal's history from the Account's line", OWN,
     "        AND c.kind IN (",
     "        AND c.status = 'active' AND c.kind IN (",
     {T53, T54}),
    ('select a row field beside the aggregates', STATUS,
     "max(a.occurred_at) AS last_at",
     "max(a.occurred_at) AS last_at, max(a.audit_ref) AS audit_ref",
     {T01}),
    # --- the status read of an rh_ bearer (owner ruling E548) ---
    ('give a bearer the estate', ROUTES,
     "    return { ok: true, audience: { kind: 'principal', principalId: String(own) } };",
     "    return { ok: true, audience: Date.now() < 0 ? { kind: 'principal', principalId: String(own) } : { kind: 'estate' } };",
     {T56, T57, T58, T59, T60, T61, T65, T66, T67, T68, T69, T70, T72, T73, T79}),
    ("give a bearer its Account's chain", ROUTES,
     "    return { ok: true, audience: { kind: 'principal', principalId: String(own) } };",
     "    return { ok: true, audience: Date.now() < 0 ? { kind: 'principal', principalId: String(own) } : sessionOwnAudience(req.principal!) };",
     {T66, T67}),
    ("drop a bearer's chain check", ROUTES,
     "    if (!own || !knowledgeAccountPrincipalId(req)) return PRINCIPAL_REFUSAL;",
     "    if (!own || (!knowledgeAccountPrincipalId(req) && Date.now() < 0)) return PRINCIPAL_REFUSAL;",
     {T30, T64, T71}),
    ("drop a bearer's own point read", ROUTES,
     "    if (source && bearer && !(await sourceReadable(req, source.id))) source = undefined;",
     "    if (source && bearer && !(await sourceReadable(req, source.id)) && Date.now() < 0) source = undefined;",
     {T69}),
    ("drop the source-list ceiling of a bearer", ROUTES,
     "(!bearer || mayListOwnSources(req))",
     "(!bearer || mayListOwnSources(req) || Date.now() > 0)",
     {T61, T70}),
    ('drop the services:read ceiling of the status read', SCOPES,
     "{ pattern: /^\\/knowledge-source-status\\/[^/]+$/, methods: ['GET'], scope: 'services:read' }",
     "{ pattern: /^\\/knowledge-source-status\\/[^/]+$/, methods: ['GET'], scope: 'authenticated' }",
     {T62, T74}),
    ("ignore the MCP tool's source argument", REGISTRY,
     "if (args.source !== undefined) return knowledgeSourceStatus(args, ctx);",
     "if (args.source !== undefined && Date.now() < 0) return knowledgeSourceStatus(args, ctx);",
     {T59, T60, T65, T66, T68, T69, T73, T75, T79, T80}),
    ("send a missing or non-string source down a path", REGISTRY,
     "  // refusal before any call, never a path the route table does not serve.\n  const source = req(args, 'source');",
     "  // refusal before any call, never a path the route table does not serve.\n"
     "  const source = typeof args.source === 'string' ? args.source : String(Date.now() < 0 ? req(args, 'source') : '');",
     {T80}),
    # --- the administrator list ---
    ('list a registered source as one registered by hand', ADMINISTRATION,
     "  return registered ? 'services' : 'by-hand';",
     "  return registered && Date.now() < 0 ? 'services' : 'by-hand';",
     {T02, T13}),
    ('put the channel bearer in the body', ADMINISTRATION,
     "        credentialReference: service.knowledgeCoreCredentialRef,",
     "        credentialReference: service.knowledgeCoreCredentialRef + JSON.stringify(resolveChannelCredential(service.knowledgeCoreCredentialRef)),",
     {T03, T13}),
    # --- the tab and the page ---
    ('treat a person who is not an administrator as an error', MODEL,
     "if (administration.status !== 401 && administration.status !== 403) throw new SourcesLoadError('failed');",
     "if (!administration.ok) throw new SourcesLoadError('failed');",
     {T33, T39, T_KA4_WHY, T_KA4_REQUEST, T_KA4_EMPTY, T_KA4C_NEW_SOURCE, T_DKC_VIEWER,
      'an address that is not the Knowledge page own is never rewritten'}),
    # D1-d (E500): the administration read must carry the Service row's trust, or a
    # pinned source reads as the default trust store on the Knowledge page.
    ('read the registrations without the Service row trust', 'backend/src/services/KnowledgeSourceAdministration.ts',
     '  const registrationRows = await registrationRowsFor(pool, capable.map((source) => source.id));\n',
     "  const registrationRows = (await pool.query('SELECT * FROM knowledge_source_registrations WHERE service_id = ANY($1::uuid[])',\n"
     "    [capable.map((source) => source.id)])).rows as RegistrationRow[];\n  void registrationRowsFor;\n",
     {T_D1D_ADMIN_TRUST}),
    ('read the owner-plane settings from the Services list', MODEL,
     "authenticatedFetch(`${API}/knowledge-source-administration`)",
     "authenticatedFetch(`${API}/services`)",
     {T32, T33, T34, T35, T36, T37, T38, T39, T41, T42, T_D1D_PINNED, T_KA4_WHY, T_KA4_REQUEST, T_KA4_EMPTY, T_KA4_ADMIN, T_KA4C_NEW_SOURCE,
      T_DKC_FRESH, T_DKC_PLUGIN, T_DKC_SERVICES, T_DKC_BY_HAND, T_DKC_VIEWER,
      'an address that is not the Knowledge page own is never rewritten',
      # d412c6cf (ATT-B5): the digestion badges and the admin link come from the administration read only.
      'shows honest digestion badges ("word search only", "not transcribed (off)", "sent to <provider>") and admin link'}),
    ('link to the settings of an unhealthy plugin', MODEL,
     "    if (plugin.schema_version !== 'rh.plugin/1' || !plugin.healthy) continue;",
     "    if (plugin.schema_version !== 'rh.plugin/1') continue;",
     {T40}),
    ('call a refusal an outage', TAB,
     "The source declined the request; this is not counted as an outage.",
     "The source declined the request, an outage.",
     {T41}),
    ('label the tabpanel by the wrong tab', PAGE,
     "aria-labelledby={knowledgeTabId(tab)}",
     "aria-labelledby={knowledgeTabId('search')}",
     # KV-G6b: the Graph tab case asserts aria-labelledby="knowledge-tab-graph" too.
     {T39, T43, T_D5_NOTES_TAB, 'KV-G6b+TAB: Graph tab appears when s.notes?.list === true or sourceDeclaresGraph(s), reads nothing until opened, and degrades cleanly on pre-G6a source_protocol_error'}),
    # --- the administrator bearer (owner ruling E612, slice KA-1) ---
    ("admit a login session or an API key as an administrator bearer", ADMIN_SESSION,
     "  if (!isBearerCredentialKind(input.authMethod)) return { ok: false, reason: 'not an rh_ bearer credential' };",
     "  if (!isBearerCredentialKind(input.authMethod) && Date.now() < 0) return { ok: false, reason: 'not an rh_ bearer credential' };",
     {T81}),
    ("admit an inactive presented principal", ADMIN_SESSION,
     "  if (!principalId || principal!.status !== 'active' || principal!.legacyIdentity) {",
     "  if (!principalId || (principal!.status !== 'active' && Date.now() < 0) || principal!.legacyIdentity) {",
     {T119}),
    ("admit a legacy presented principal", ADMIN_SESSION,
     "  if (!principalId || principal!.status !== 'active' || principal!.legacyIdentity) {",
     "  if (!principalId || principal!.status !== 'active' || (principal!.legacyIdentity && Date.now() < 0)) {",
     {T120}),
    ("drop the services:read condition", ADMIN_SESSION,
     "  if (!holdsScope(input.scopes, ADMINISTRATOR_BEARER_READ_SCOPE) && !holdsScope(input.scopes, 'root')) {",
     "  if (!holdsScope(input.scopes, ADMINISTRATOR_BEARER_READ_SCOPE) && !holdsScope(input.scopes, 'root') && Date.now() < 0) {",
     {T83}),
    ("read the store for every caller (drop the shortcut)", ADMIN_SESSION,
     "  if (!isAdministratorRole(requestRole)) return { ok: false, reason: 'the chain-root Account is not an administrator' };",
     "  if (!isAdministratorRole(requestRole) && Date.now() < 0) return { ok: false, reason: 'the chain-root Account is not an administrator' };",
     {T84}),
    ("admit when the chain cannot be read", ADMIN_SESSION,
     "    return { ok: false, reason: 'the chain could not be read' };",
     "    return { ok: true, accountId: principalId, via: 'account' };",
     {T124}),
    ("trust a chain that is not alive", ADMIN_SESSION,
     "  if (!chain?.alive || links.length === 0 || links[0].principalId !== principalId) {",
     "  if ((!chain?.alive && Date.now() < 0) || links.length === 0 || links[0].principalId !== principalId) {",
     {T123}),
    ("trust a chain whose acting link is another principal", ADMIN_SESSION,
     "  if (!chain?.alive || links.length === 0 || links[0].principalId !== principalId) {",
     "  if (!chain?.alive || links.length === 0 || (links[0].principalId !== principalId && Date.now() < 0)) {",
     {T86}),
    ("admit a chain with a disabled link", ADMIN_SESSION,
     "  if (links.some((link) => link.legacyIdentity || link.status !== 'active')) {",
     "  if (links.some((link) => link.legacyIdentity || (link.status !== 'active' && Date.now() < 0))) {",
     {T121}),
    ("admit a chain with a legacy link", ADMIN_SESSION,
     "  if (links.some((link) => link.legacyIdentity || link.status !== 'active')) {",
     "  if (links.some((link) => (link.legacyIdentity && Date.now() < 0) || link.status !== 'active')) {",
     {T122}),
    ("admit a chain root that is not a person", ADMIN_SESSION,
     "  if (account.kind !== 'human' || account.parentPrincipalId || !isAdministratorRole(account.role)) {",
     "  if ((account.kind !== 'human' && Date.now() < 0) || account.parentPrincipalId || !isAdministratorRole(account.role)) {",
     {T87}),
    ("trust the request for the role (drop the live role check)", ADMIN_SESSION,
     "  if (account.kind !== 'human' || account.parentPrincipalId || !isAdministratorRole(account.role)) {",
     "  if (account.kind !== 'human' || account.parentPrincipalId || (!isAdministratorRole(account.role) && Date.now() < 0)) {",
     {T88, T89, T90, T91, T92, T93, T94, T95}),
    ("never admit an Account credential", ADMIN_SESSION,
     "  if (links.length === 1) return { ok: true, accountId: account.principalId, via: 'account' };",
     "  if (links.length === 1 && Date.now() < 0) return { ok: true, accountId: account.principalId, via: 'account' };",
     {T96, T97, T98}),
    ("admit an Agent link", ADMIN_SESSION,
     "    if (link.kind !== 'service' || link.boundTaskId || link.parentPrincipalId !== links[i + 1].principalId) {",
     "    if ((link.kind !== 'service' && Date.now() < 0) || link.boundTaskId || link.parentPrincipalId !== links[i + 1].principalId) {",
     {T99}),
    ("admit a Task-bound Connector", ADMIN_SESSION,
     "    if (link.kind !== 'service' || link.boundTaskId || link.parentPrincipalId !== links[i + 1].principalId) {",
     "    if (link.kind !== 'service' || (link.boundTaskId && Date.now() < 0) || link.parentPrincipalId !== links[i + 1].principalId) {",
     {T100}),
    ("admit a chain whose links are not parent to child", ADMIN_SESSION,
     "    if (link.kind !== 'service' || link.boundTaskId || link.parentPrincipalId !== links[i + 1].principalId) {",
     "    if (link.kind !== 'service' || link.boundTaskId || (link.parentPrincipalId !== links[i + 1].principalId && Date.now() < 0)) {",
     {T101}),
    ("treat every Connector as the Main", ADMIN_SESSION,
     "  if (resolved.mainAccountOf(links) === account.principalId) return { ok: true, accountId: account.principalId, via: 'main' };",
     "  if (resolved.mainAccountOf(links) === account.principalId || Date.now() > 0) return { ok: true, accountId: account.principalId, via: 'main' };",
     {T57, T63, T66, T67, T72, T76, T102, T103, T104, T105, T106, T107, T108, T109}),
    ("never admit the Main", ADMIN_SESSION,
     "  if (resolved.mainAccountOf(links) === account.principalId) return { ok: true, accountId: account.principalId, via: 'main' };",
     "  if (resolved.mainAccountOf(links) === account.principalId && Date.now() < 0) return { ok: true, accountId: account.principalId, via: 'main' };",
     {T66, T110, T111, T112, T113, T114, T115, T116}),
    ("admit a Connector without services:admin", ADMIN_SESSION,
     "  if (holdsScope(input.scopes, ADMINISTRATOR_BEARER_CONNECTOR_SCOPE)) {",
     "  if (holdsScope(input.scopes, ADMINISTRATOR_BEARER_CONNECTOR_SCOPE) || Date.now() > 0) {",
     {T57, T63, T66, T67, T72, T76, T102, T103, T108, T109}),
    ("never admit a services:admin Connector", ADMIN_SESSION,
     "  if (holdsScope(input.scopes, ADMINISTRATOR_BEARER_CONNECTOR_SCOPE)) {",
     "  if (holdsScope(input.scopes, ADMINISTRATOR_BEARER_CONNECTOR_SCOPE) && Date.now() < 0) {",
     {T104, T105, T106, T107}),
    ("never give an administrator bearer the administration list", ROUTES,
     "    if ((await administratorBearerOf(req)).ok) return { ok: true, standing: 'administrator' };\n    return administratorBearerRefusal(KNOWLEDGE_SOURCE_ADMINISTRATION_ACT",
     "    if ((await administratorBearerOf(req)).ok && Date.now() < 0) return { ok: true, standing: 'administrator' };\n    return administratorBearerRefusal(KNOWLEDGE_SOURCE_ADMINISTRATION_ACT",
     {T110}),
    ("give every bearer the administration list", ROUTES,
     "    if ((await administratorBearerOf(req)).ok) return { ok: true, standing: 'administrator' };\n    return administratorBearerRefusal(KNOWLEDGE_SOURCE_ADMINISTRATION_ACT",
     "    if ((await administratorBearerOf(req)).ok || Date.now() > 0) return { ok: true, standing: 'administrator' };\n    return administratorBearerRefusal(KNOWLEDGE_SOURCE_ADMINISTRATION_ACT",
     {T06, T10, T63, T76, T102, T117}),
    ("never give an administrator bearer the estate status", ROUTES,
     "    if ((await administratorBearerOf(req)).ok) return { ok: true, audience: { kind: 'estate' } };",
     "    if ((await administratorBearerOf(req)).ok && Date.now() < 0) return { ok: true, audience: { kind: 'estate' } };",
     {T66, T111}),
    ("hold an administrator bearer's estate read to its own source list", ROUTES,
     "    const bearer = isBearerCredentialKind(req.authMethod) && decided.audience.kind !== 'estate';",
     "    const bearer = isBearerCredentialKind(req.authMethod);",
     {T111}),
    ("never give an administrator bearer the registration reads", REGISTRATIONS,
     "    if ((await administratorBearerOf(req)).ok) return { ok: true, standing: 'administrator' };",
     "    if ((await administratorBearerOf(req)).ok && Date.now() < 0) return { ok: true, standing: 'administrator' };",
     {T112, T113}),
    ("give every bearer the registration reads", REGISTRATIONS,
     "    if ((await administratorBearerOf(req)).ok) return { ok: true, standing: 'administrator' };",
     "    if ((await administratorBearerOf(req)).ok || Date.now() > 0) return { ok: true, standing: 'administrator' };",
     {T63, T103}),
    ("drop the services:read ceiling of the registration reads", SCOPES,
     "  { pattern: /^\\/knowledge-source-registrations\\/[^/]+(\\/return-bundle)?$/, methods: ['GET'], scope: 'services:read' },",
     "  { pattern: /^\\/knowledge-source-registrations\\/[^/]+(\\/return-bundle)?$/, methods: ['GET'], scope: 'authenticated' },",
     {T118}),
    ("hand an installer a bundle naming a placeholder issuer", REGISTRY,
     "      if (/\\.invalid(?::\\d+)?\\//.test(String((bundle as Record<string, unknown>).issuer ?? ''))) {",
     "      if (/\\.invalid(?::\\d+)?\\//.test(String((bundle as Record<string, unknown>).issuer ?? '')) && Date.now() < 0) {",
     {T113}),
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
    return name, f'{name}_kspdrill_template', f'{name}_kspdrill_original'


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
    copy = Path(tempfile.mkdtemp(prefix='knowledge-source-pages-drill-'))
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
