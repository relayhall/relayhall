#!/usr/bin/env python3
"""Mutation drill for LENSES-c slice c2, THE STEWARD GRANT ARM (AUTHZ amendment
AZ-A8, ratified by owner ruling E483 with edits 1-3 and answers 1-4; F2
subtask 2085756): every guard of SA-1 and SA-4 ships a mutation proven to
redden it alone.

Each control below edits literal anchors in a disposable copy of the tree -
the TypeScript of the arm, its route, its scope rules or the grant writer -
and runs two suites, the live one against a REAL disposable PostgreSQL
through the production router:

  backend/src/__tests__/stewardGrantArmLive.test.ts   (rows: SA-1, SA-4, R-13, Q7, the locks)
  backend/src/__tests__/stewardGrantArm.test.ts       (source: routes, order, the pure parts, the writer)

A control is RED only when the suites fail at EXACTLY its declared set of
tests, each for an assertion (never a compile error, a timeout or a crashed
fixture). Every control declares a different set, so no two controls can be
satisfied by one assertion, and a mutation that reddens nothing fails the
drill. The source tree is never edited: its bytes are fingerprinted before and
after, and a closing baseline proves the copy was restored.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/steward-grant-mutations.py --output-dir /tmp/steward-grant-drill [--only ID,ID]
  python3 scripts/steward-grant-mutations.py --describe   # checks every anchor, no database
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
    'src/__tests__/stewardGrantArmLive.test.ts',
    'src/__tests__/stewardGrantArm.test.ts',
]
ARM = 'backend/src/services/StewardGrantService.ts'
GRANTS = 'backend/src/services/GrantService.ts'
ROUTES = 'backend/src/routes/groups.ts'
SCOPES = 'backend/src/utils/scopeMap.ts'

# ── the tests, by title (assertionResults[].title) ──
# stewardGrantArmLive.test.ts, (1) SA-1 admitted
OK_OWNER = ('admitted: a live owner shares read on a project it holds; origin steward, grantee G, grantor the owner; '
            'audited with standing and step-up; the token is spent; a member now reads it')
OK_MANAGER = 'admitted: a live manager shares write it holds; standing group-manager'
OK_TYPES = 'admitted for a skill (use) and a service (invoke), each held by the owner'
OK_SOURCES = ('admitted through a write grant for read, through an Access profile with no expiry, and through a Group '
              'the owner belongs to (R-d)')
# (2) SA-1 refusals
STANDING = ('a plain member, an outsider, an owner of another Group, root and an operator session are '
            'STEWARD_GRANT_REQUIRES_STEWARD; nothing written, the token live, audited')
INERT = 'an inert owner (left the Group) is refused; back in the Group, the same owner shares'
REMOVED = ('a removed steward is refused, and so is an owner promoted to operator (an elevated role makes the row '
           'inert)')
PERSON = ('a service Account holding a live owner row, and a caller acting through a chain, are not a person acting '
          'as itself')
ABSENT_GROUP = 'an absent Group answers the steward code, so the gate is no existence oracle'
BEARER = ("a bearer holding root and the owner's own Connector are STEWARD_GRANT_REQUIRES_SESSION, audited, the "
          'token live')
GRANTEE = ('a body naming a grantee (granteeType, granteeId) is UNKNOWN_FIELD, audited, so the grantee is always this '
           'Group')
CLAUSE3 = ('clause 3: admin is STEWARD_GRANT_VERB_REFUSED, a NULL or absent resourceId is '
           'STEWARD_GRANT_WILDCARD_REFUSED, and task, report, phase, personality and surface are '
           'STEWARD_GRANT_TYPE_REFUSED')
CLAUSE4 = 'clause 4: an absent object and an existing object the owner cannot read answer the SAME 404 body'
CAP = ('clause 2: a steward that reads a project shares read but not write, and a skill it reads but cannot use is '
       'not shared for use (STEWARD_GRANT_CONTENT_CAP)')
CAP_EXPIRED = ('clause 2: an expired write grant is no source, and an object the steward reads only as its person '
               'owner is not shared')
CEILING = ('clause 2 and the role ceiling: a viewer owner and a viewer manager holding write on a project and use on '
           'a skill, which they cannot exercise, are STEWARD_GRANT_CONTENT_CAP; the editor member gets no access')
CEILING_OK = ('within the role ceiling a share is admitted: the viewer owner shares read it holds through write, an '
              'editor manager with the same sources shares write and use, and the editor member writes only after the '
              'write share')
HORIZON = ('clause 5: under a source expiring at T, no expiry and T + 1 h are STEWARD_GRANT_BEYOND_HORIZON naming T, '
           'and T - 1 h is admitted')
HORIZON_MAX = ('clause 5: the horizon is the LATEST source, and an unexpiring profile source admits no expiry beside '
               'an expiring grant (A-L47)')
DUPLICATE = 'a duplicate share is GRANT_EXISTS before the step-up, the token live'
TOKENS = ('a missing, replayed, other-Group or revoke-bound token is STEP_UP_REQUIRED with the challenge, and nothing '
          'is written')
SURVIVES = ('no refusal spends the token: ONE token survives a body, a type, a 404, a cap and a duplicate refusal, '
            'then shares')
# (3) never widen
LOST = ('a held object whose access is later lost gives no new authority: the next share is refused, and the '
        'earlier row stays (clause 11 residue)')
GRANTS_ROOT = ('/grants keeps root on every method: a live owner session is refused POST /grants for its Group and '
               'DELETE /grants/:id for its own steward row')
SR2 = 'SR-2 shows the steward row to a live steward, origin steward and no grantor'
MCP = 'MCP: no tool names the steward grant arm or reaches /groups'
# (4) SA-4
REVOKE_OK = ("admitted both ways: the owner revokes the manager's row and the manager revokes the owner's; audited "
             'with standing and step-up; the token is spent')
REVOKE_ORIGIN = ('a manual row and a creation-default row on the Group are STEWARD_REVOKE_ORIGIN_REFUSED, the row '
                 'kept, the token live')
REVOKE_PROJECTION = ('a steward row of another Group, a principal grant and an absent id are STEWARD_GRANT_NOT_FOUND '
                     'on this Group, nothing removed')
REVOKE_STANDING = ('a plain member, an inert steward and root are STEWARD_GRANT_REQUIRES_STEWARD; a bearer holding '
                   'root is STEWARD_GRANT_REQUIRES_SESSION; the row kept')
REVOKE_TOKENS = ('a missing or grant-bound token is STEP_UP_REQUIRED with the challenge; a body key other than '
                 'stepUpToken is UNKNOWN_FIELD')
# (5), (U)
R13 = ('over grant, Group, wildcard, profile exact, all-of-type, all-except, expired, admin and write sources, '
       'capSources is non-empty exactly where the selector predicate admits')
LOCK = "the steward's member row is held: removeMember waits until the act's checks commit"
# (6) Q7: an exact source for a Project's read and write
Q7_HOLDERS = ('Q7: a project held only through an Access-profile rule or a typed wildcard grant is not shared for read '
              'or write (content_cap_exact); the steward reaches no Task of it, and after the refusal neither does a '
              'member')
Q7_EXACT = ('Q7: an exact live grant admits the share, its own or through a Group the steward belongs to; a member then '
            'reaches the Task as the steward does, and an exact read source confers no write')
Q7_HORIZON = ('Q7: the horizon of a project read share is the exact grant alone: beside an unexpiring rule and a typed '
              'wildcard, no expiry and T + 1 h are STEWARD_GRANT_BEYOND_HORIZON naming T, and T - 1 h is admitted')
Q7_EXPIRED = 'Q7: an expired exact grant beside a live rule or a typed wildcard is no exact source (content_cap_exact)'
Q7_RACE = ('Q7: an exact source revoked while the share runs: the share waits on it, then refuses (content_cap_exact), '
           'for the grant row and for the membership that carried it')
Q7_EDIT_VERB = ('Q7: an exact write source edited down to read while a write share waits on it: the share refuses '
                '(content_cap_exact) and no member reaches the Task')
Q7_EDIT_WILDCARD = ('Q7: an exact source edited to the typed wildcard while the share waits on it: the share refuses '
                    '(content_cap_exact) and no member reaches the Task')
Q7_EDIT_MOVED = ('Q7: an exact source moved to another project while the share waits on it: the share refuses '
                 '(content_cap_exact) and no member reaches the Task')
Q7_EDIT_EXPIRED = ('Q7: an exact source whose expiry is moved into the past while the share waits on it: the share '
                   'refuses (content_cap_exact) and no member reaches the Task')
Q7_HANDOVER = ('Q7: an exact source handed over to a task-bounded role while the share waits on it (the task-terminal '
               'access-request handover) backs no share: refused (content_cap_exact), and no member reaches the project '
               'or its Task once that task ends')
Q7_UNHELD = ('Q7: an exact source that appears while the share waits is not held by the act, so it backs nothing: '
             'refused (content_cap_exact)')
Q7_EDITS = {Q7_EDIT_VERB, Q7_EDIT_WILDCARD, Q7_EDIT_MOVED, Q7_EDIT_EXPIRED, Q7_HANDOVER}
# stewardGrantArm.test.ts
def ceiling(method, route, scope):
    return f'c2 route ceiling: {method} {route} resolves to {scope}'
G = '0b7a5ff6-3c1d-4c21-9a4f-1f1f1f1f1f1f'
X = '7c0e4a3e-1f2b-4c3d-8e9f-0a1b2c3d4e5f'
U_POST = ceiling('POST', f'/groups/{G}/grants', 'authenticated')
U_DELETE = ceiling('DELETE', f'/groups/{G}/grants/{X}', 'authenticated')
U_GRANTS_GET = ceiling('GET', '/grants', 'root')
U_GRANTS_POST = ceiling('POST', '/grants', 'root')
U_GRANTS_PATCH = ceiling('PATCH', f'/grants/{X}', 'root')
U_GRANTS_DELETE = ceiling('DELETE', f'/grants/{X}', 'root')
U_GRANTS_BULK = ceiling('POST', '/grants/bulk-revoke', 'root')
U_RULE_ORDER = 'the two steward grant rules are listed BEFORE the /groups rules (first match wins)'
U_BODY = "the create body admits no grantee key: the grantee is the route's Group"
U_SA1_ORDER = ('SA-1 runs the standing, clause 3, the ceiling, clause 4, the cap, the horizon and the duplicate, then '
               'the ONE step-up, then the write')
U_SA4_ORDER = 'SA-4 runs the standing, the projection, the origin test, then the ONE step-up, then the delete'
U_STANDING = ('the standing asks the login-session seam first, then the person, then a LIVE owner or manager row with '
              'its locks')
U_ADMIN = 'no part of the arm evaluates the admin verb or asks a *:admin scope'
U_CLAUSE3 = 'clause 3: the three types and the four verbs, exactly'
U_CEILING = 'the manager ceiling: an owner keeps the four, a manager only what the ceiling admits'
U_HORIZON = 'the covering horizon is the LATEST source, infinity when any source is unexpiring, undefined with none'
U_WITHIN = 'within the horizon: NULL only under infinity, and never past it'
U_VERBS = 'the source verbs are the ones the request path admits for the action'
U_CAP = ('capSources composes exactly the two seams the request path composes, with excludeVehicleRole, rendered by '
         'the shared renderer')
U_WRITER = 'the one statement that writes the steward origin is GrantService.create, behind its steward context'
U_Q7_NEEDS = ("Q7: a share needs an exact source exactly where the exact-only Project-to-Task arm carries its verb, by "
              "that arm's own function")
U_Q7_COVERS = "Q7: an exact source backs a share only when its own Task reach covers the share's"
U_Q7_NOT_EXACT = 'Q7: a profile rule or a wildcard grant is never an exact source'
U_Q7_REREAD = "Q7: the held rows are found again through the cap's own seam, restricted to them, then the coverage rule"
U_Q7_LOCK = ('Q7: the exact sources are held for the act: each grant row and the membership carrying a Group grant, '
             'FOR SHARE')

POST_RULE = "  { pattern: /^\\/groups\\/[^/]+\\/grants$/, methods: ['POST'], scope: 'authenticated' },\n"
DELETE_RULE = "  { pattern: /^\\/groups\\/[^/]+\\/grants\\/[^/]+$/, methods: ['DELETE'], scope: 'authenticated' },\n"
GROUPS_ROOT = "  { pattern: /^\\/groups(\\/|$)/, scope: 'root' },\n"
GRANTS_RULE = "  { pattern: /^\\/grants(\\/|$)/, scope: 'root' },\n"
STANDING_ROWS = "      liveStewardRows({ group: '$1', account: '$2', roles: \"ARRAY['owner', 'manager']::text[]\", lock: true }),\n"

# Each control's declared must-fail set is in MUST_FAIL below. The sets were
# predicted from the mutation, checked against a full run of the drill, and
# every difference was read before it was accepted (a register test that pins
# the mutated line, or a shared test such as SURVIVES that also crosses it).
CONTROLS = [
    # ── the route register ──
    ('R1', 'route', 'the steward grant POST rule is moved after the /groups rules, so the root rule answers a steward first',
     [(SCOPES, POST_RULE, ''), (SCOPES, GROUPS_ROOT, GROUPS_ROOT + POST_RULE)],
     None),
    ('R2', 'route', 'the steward revoke DELETE rule is removed: the /groups root rule answers it',
     [(SCOPES, DELETE_RULE, '')],
     None),
    ('R3', 'clause 12', '/grants is opened to any authenticated caller (a second steward path beside the Group route)',
     [(SCOPES, GRANTS_RULE, "  { pattern: /^\\/grants(\\/|$)/, scope: 'authenticated' },\n")],
     None),
    ('B1', 'clause 1', 'the create body admits granteeType and granteeId (the grantee is no longer fixed by the route)',
     [(ROUTES, "const STEWARD_GRANT_FIELDS = ['resourceType', 'resourceId', 'verb', 'expiresAt', 'stepUpToken'];",
       "const STEWARD_GRANT_FIELDS = ['resourceType', 'resourceId', 'verb', 'expiresAt', 'stepUpToken', 'granteeType', 'granteeId'];")],
     None),
    # ── the standing ──
    ('S1', 'clause 1', 'the standing skips the login-session test: a bearer reaches the steward check',
     [(ARM, "    if (!isLoginSessionKind(caller.authMethod)) {\n",
       "    if (!isLoginSessionKind(caller.authMethod) && caller.chainLength < 0) {\n")],
     None),
    ('S2', 'E483 edit 1', 'the standing reads owner rows only: a manager is no steward',
     [(ARM, STANDING_ROWS, STANDING_ROWS.replace("ARRAY['owner', 'manager']", "ARRAY['owner']"))],
     None),
    ('S3', 'E483 answer 2', 'the standing reads RAW steward rows, not the live fragment: an inert row is a steward',
     [(ARM, STANDING_ROWS,
       "      String(liveStewardRows).length < 0 ? '' : 'SELECT steward_row.role FROM group_stewards steward_row WHERE steward_row.group_id = $1 AND steward_row.account_principal_id = $2',\n")],
     None),
    ('S4', 'clause 10', 'the standing admits any kind but an agent: a service Account is a steward for the act',
     [(ARM, "    if (!person || person.kind !== 'human' || person.status !== 'active' || person.parent_principal_id\n",
       "    if (!person || person.kind === 'agent' || person.status !== 'active' || person.parent_principal_id\n")],
     None),
    ('S5', 'locks', "the standing takes no row locks: a concurrent member removal slips in",
     [(ARM, STANDING_ROWS, STANDING_ROWS.replace('lock: true', 'lock: false'))],
     None),
    # ── clause 3 and the ceiling ──
    ('C1', 'clause 3(d)', 'the type set gains task, report, phase and personality',
     [(ARM, "export const STEWARD_GRANT_RESOURCE_TYPES: readonly GrantResourceType[] = ['project', 'skill', 'service', 'tool'];",
       "export const STEWARD_GRANT_RESOURCE_TYPES: readonly GrantResourceType[] = ['project', 'skill', 'service', 'tool', 'task', 'report', 'phase', 'personality'];")],
     None),
    ('C2', 'clause 3(b)', 'a NULL resourceId is no longer the named wildcard refusal',
     [(ARM, "      if (input.resourceId === undefined || input.resourceId === null) {\n",
       "      if (input.resourceId === undefined && input.resourceId === null) {\n")],
     None),
    ('C3', 'clause 3(a)', 'admin joins the steward verbs',
     [(ARM, "export const STEWARD_GRANT_VERBS: readonly GrantVerb[] = ['read', 'write', 'use', 'invoke'];",
       "export const STEWARD_GRANT_VERBS: readonly GrantVerb[] = ['read', 'write', 'use', 'invoke', 'admin'];")],
     None),
    ('C4', 'ceiling', 'the manager is no longer held to the write set',
     [(ARM, "  return STEWARD_GRANT_VERBS.filter((verb) => role === 'owner' || ceiling.includes(verb));",
       "  return STEWARD_GRANT_VERBS.filter((verb) => role === 'owner' || role === 'manager' || ceiling.includes(verb));")],
     None),
    # ── clause 4, the cap, the horizon ──
    ('T1', 'clause 4', 'the existence-and-read check is skipped: an absent or hidden object reaches the cap',
     [(ARM, "      if (!readable.has(resourceId)) throw TARGET_HIDDEN();\n",
       "      if (!readable.has(resourceId) && resourceId.length < 0) throw TARGET_HIDDEN();\n")],
     None),
    ('K1', 'clause 2', 'the content cap is skipped: a steward shares what it does not hold',
     [(ARM, "      if (sources.length === 0) {\n        throw refuse(403, 'STEWARD_GRANT_CONTENT_CAP',",
       "      if (sources.length < 0) {\n        throw refuse(403, 'STEWARD_GRANT_CONTENT_CAP',")],
     None),
    ('K2', 'clause 2', 'the cap reads the requested verb only, not every verb the request path admits for it',
     [(ARM, "  return GRANT_VERBS.filter((source) => grantAllows(source, verb));",
       "  return GRANT_VERBS.filter((source) => source === verb || (grantAllows(source, verb) && source.length < 0));")],
     None),
    ('K4', 'clause 2', 'the cap no longer asks the request path\'s point decision for the conferred verb: a viewer '
     'confers write or use it holds but cannot exercise (the round-1 widening)',
     [(ARM, "      if (!exercisable.has(resourceId)) {\n",
       "      if (!exercisable.has(resourceId) && resourceId.length < 0) {\n")],
     None),
    ('K3', 'clause 2', 'the cap drops excludeVehicleRole, so it no longer composes the request path\'s seam',
     [(ARM, "    const grant = grantService.activeGrantCondition(params.length + 1, { excludeVehicleRole: true });",
       "    const grant = grantService.activeGrantCondition(params.length + 1, {});")],
     None),
    # ── probe Q7: a Project read or write share stands on an exact live grant ──
    ('X1', 'Q7 exact source', 'the exact-source check is skipped: a Project held through a profile rule or a typed '
     'wildcard is shared for read or write, and the Group reaches its Tasks (the round-2 widening)',
     [(ARM, "      if (backing.length === 0) {\n", "      if (backing.length < 0) {\n")],
     None),
    ('X4', 'Q7 exact source', 'the exact-source rule covers read only: a write share rides on a profile rule or a '
     'typed wildcard',
     [(ARM, "  return resourceType === 'project' && AUTHORIZATION_ACTIONS.some(",
       "  return resourceType === 'project' && verb === 'read' && AUTHORIZATION_ACTIONS.some(")],
     None),
    # X5 is held by the unit register alone: at the cap and at the re-read the seam is
    # asked only for source verbs that already cover (sourceVerbsFor, K2's guard), so
    # this binds the exact source to the Project-to-Task arm's own function as a second lock.
    ('X5', 'Q7 exact source', "an exact source's verb is not held to the share's Task reach by the Project-to-Task "
     "arm's own function",
     [(ARM, "  return sources.filter((source) => source.kind === 'grant' && source.exact && coversTaskReach(source.verb, verb));",
       "  return sources.filter((source) => source.kind === 'grant' && source.exact && (coversTaskReach(source.verb, verb) || verb.length > 0));")],
     None),
    # X6 likewise: the re-read asks the seam for the exact coordinate (X7's guard), so a
    # wildcard row never reaches the backing set; this is the rule's own second lock.
    ('X6', 'Q7 exact source', 'a typed wildcard grant counts as an exact source',
     [(ARM, "  return sources.filter((source) => source.kind === 'grant' && source.exact && coversTaskReach(source.verb, verb));",
       "  return sources.filter((source) => source.kind === 'grant' && (source.exact || source.verb.length > 0) && coversTaskReach(source.verb, verb));")],
     None),
    ('X2', 'Q7 horizon', 'the horizon of a Project read or write share is taken from every source again, so an '
     'unexpiring profile rule or wildcard outlasts the exact grant',
     [(ARM, "      const horizon = coveringHorizon(backing) ?? null;\n", "      const horizon = coveringHorizon(sources) ?? null;\n")],
     None),
    ('X3', 'Q7 locks', 'the exact sources are read without locks: a revoke committed mid-share leaves a share standing '
     'on nothing',
     [(ARM, "      ORDER BY g.id\n        FOR SHARE OF g`,", "      ORDER BY g.id`,"),
      (ARM, "        ORDER BY gm.group_id\n          FOR SHARE OF gm`,", "        ORDER BY gm.group_id`,")],
     None),
    ('X7', 'Q7 locks', "the re-read drops the seam's exact coordinate: a source edited to the typed wildcard "
     'mid-share still backs the share',
     [(ARM, "    const seam = grantService.activeGrantCondition(params.length + 1, { exactOnly: true, excludeVehicleRole: true });",
       "    const seam = grantService.activeGrantCondition(params.length + 1, { excludeVehicleRole: true });")],
     None),
    ('X8', 'Q7 locks', 'the held rows are not found again at all: the pre-lock sources back the share however the '
     'rows changed while it waited',
     [(ARM, "  return exactSourcesFor(verb, fresh);\n",
       "  return String(fresh).length < 0 ? exactSourcesFor(verb, fresh)\n"
       "    : exact.filter((source) => locked.some((row: any) => String(row.id) === source.id));\n")],
     None),
    ('X9', 'Q7 locks', "the re-read drops the seam's vehicle term: a source handed over to a task-bounded role "
     'mid-share still backs a durable Group grant',
     [(ARM, "    const seam = grantService.activeGrantCondition(params.length + 1, { exactOnly: true, excludeVehicleRole: true });",
       "    const seam = grantService.activeGrantCondition(params.length + 1, { exactOnly: true });")],
     None),
    ('X10', 'Q7 locks', 'the re-read is not restricted to the rows the act holds: a source that appeared while the '
     'share waited, which nothing holds, backs it',
     [(ARM, "      + ' AND g.id = ANY($2::uuid[])');", "      + ' AND $2::uuid[] IS NOT NULL');")],
     None),
    ('H1', 'clause 5', 'the horizon is not enforced: a temporary source becomes a permanent share',
     [(ARM, "      if (!withinHorizon(expiresAt, horizon)) {\n", "      if (!withinHorizon(expiresAt, null)) {\n")],
     None),
    ('H2', 'clause 5', 'the horizon is the EARLIEST source (min), not the latest (max)',
     [(ARM, "    .reduce((latest, next) => (next.getTime() > latest.getTime() ? next : latest))",
       "    .reduce((latest, next) => (next.getTime() < latest.getTime() ? next : latest))")],
     None),
    ('D1', 'duplicate', 'the duplicate is no longer named before the step-up (the unique key answers it after)',
     [(ARM, "      if (existing.rows.length > 0) {\n", "      if (existing.rows.length < 0) {\n")],
     None),
    # ── answer 1: the step-ups ──
    ('U1', 'E483 answer 1', 'the share consumes a step-up bound to the REVOKE act',
     [(ARM, "          action: STEWARD_GRANT_ACT,\n          targetId: id,\n",
       "          action: STEWARD_REVOKE_ACT,\n          targetId: id,\n")],
     None),
    ('U2', 'E483 answer 1', 'the revoke consumes a step-up bound to the SHARE act',
     [(ARM, "          action: STEWARD_REVOKE_ACT,\n          targetId: id,\n",
       "          action: STEWARD_GRANT_ACT,\n          targetId: id,\n")],
     None),
    # ── clause 11: the origin ──
    ('W1', 'clause 11', "the steward-written row is stored as origin 'manual'",
     [(GRANTS, "           VALUES ($1, $2, $3, $4, $5, $6, $7, 'steward')\n", "           VALUES ($1, $2, $3, $4, $5, $6, $7, 'manual')\n")],
     None),
    # ── SA-4 ──
    ('V1', 'clause 6', 'the revoke reaches a manual or creation-default row on the Group',
     [(ARM, "      if (row.rows[0].origin !== 'steward') {\n", "      if (row.rows[0].origin === 'never') {\n")],
     None),
    ('V2', 'SA-4', "the revoke resolves the row by id alone: another Group's or a principal's row is revoked",
     [(ARM, "        `SELECT origin FROM grants WHERE id = $1 AND grantee_type = 'group' AND grantee_id = $2 FOR UPDATE`,",
       "        `SELECT origin FROM grants WHERE id = $1 AND $2::uuid IS NOT NULL FOR UPDATE`,")],
     None),
    # ── steward.refuse ──
    ('A2', 'steward.refuse', "the routes' body refusals are answered but never recorded",
     [(ROUTES, "  await auditService.record({\n    action: 'steward.refuse', actor: auditActorFromRequest(req), outcome: 'denied',",
       "  if (key.length < 0) await auditService.record({\n    action: 'steward.refuse', actor: auditActorFromRequest(req), outcome: 'denied',")],
     None),
    ('A1', 'steward.refuse', "the arm's refusals are answered but never recorded",
     [(ARM, "    if (!(e instanceof GroupError)) return;\n", "    if (e instanceof GroupError || !(e instanceof GroupError)) return;\n")],
     None),
]

# The must-fail sets, by control id (see the CONTROLS note).
MUST_FAIL = {
    'R1': {OK_OWNER, OK_MANAGER, OK_TYPES, OK_SOURCES, STANDING, INERT, REMOVED, ABSENT_GROUP, BEARER, CLAUSE3, CLAUSE4,
           CAP, CAP_EXPIRED, CEILING, CEILING_OK, HORIZON, HORIZON_MAX, DUPLICATE, TOKENS, SURVIVES, LOST, GRANTS_ROOT,
           SR2, REVOKE_OK, U_POST, U_RULE_ORDER, GRANTEE, Q7_HOLDERS, Q7_EXACT, Q7_HORIZON, Q7_EXPIRED, Q7_RACE, Q7_UNHELD} | Q7_EDITS,
    'R2': {REVOKE_OK, REVOKE_ORIGIN, REVOKE_PROJECTION, REVOKE_STANDING, REVOKE_TOKENS, U_DELETE, U_RULE_ORDER},
    'R3': {GRANTS_ROOT, U_GRANTS_GET, U_GRANTS_POST, U_GRANTS_PATCH, U_GRANTS_DELETE, U_GRANTS_BULK},
    'B1': {GRANTEE, U_BODY, SURVIVES},
    'S1': {BEARER, REVOKE_STANDING, U_STANDING},
    'S2': {OK_MANAGER, CEILING, CEILING_OK, REVOKE_OK, U_STANDING, Q7_EXPIRED},
    'S3': {INERT, REMOVED, REVOKE_STANDING, U_STANDING, LOCK},
    'S4': {PERSON, U_STANDING},
    'S5': {LOCK, U_STANDING},
    'C1': {CLAUSE3, U_CLAUSE3},
    'C2': {CLAUSE3},
    'C3': {CLAUSE3, U_CLAUSE3, U_ADMIN, U_CEILING, U_Q7_NEEDS},
    'C4': {U_CEILING},
    'T1': {CLAUSE4, LOST},
    'K1': {CAP, CAP_EXPIRED},
    'K2': {OK_SOURCES, CEILING_OK, R13, U_VERBS, HORIZON_MAX},
    'K3': {U_CAP},
    'K4': {CEILING},
    'H1': {HORIZON, U_SA1_ORDER, Q7_EXACT, Q7_HORIZON},
    'X1': {Q7_HOLDERS, Q7_EXACT, Q7_EXPIRED, Q7_RACE, Q7_UNHELD} | Q7_EDITS,
    'X4': {Q7_HOLDERS, Q7_EXACT, Q7_EXPIRED, U_Q7_NEEDS, Q7_EDIT_VERB},
    'X5': {U_Q7_COVERS},
    'X6': {U_Q7_NOT_EXACT},
    'X2': {Q7_HORIZON, U_SA1_ORDER},
    'X3': {Q7_RACE, Q7_UNHELD, U_Q7_LOCK} | Q7_EDITS,
    'X7': {Q7_EDIT_WILDCARD, U_Q7_REREAD},
    'X8': {Q7_RACE, Q7_UNHELD, U_Q7_REREAD} | Q7_EDITS,
    'X9': {Q7_HANDOVER, U_Q7_REREAD},
    'X10': {Q7_UNHELD, U_Q7_REREAD},
    'H2': {HORIZON_MAX, U_HORIZON},
    'D1': {DUPLICATE},
    'U1': {OK_OWNER, OK_MANAGER, OK_TYPES, OK_SOURCES, CEILING_OK, INERT, HORIZON, HORIZON_MAX, TOKENS, SURVIVES, LOST,
           GRANTS_ROOT, SR2, REVOKE_OK, U_SA1_ORDER, Q7_HOLDERS, Q7_EXACT, Q7_HORIZON},
    'U2': {REVOKE_OK, REVOKE_TOKENS, U_SA4_ORDER},
    'W1': {OK_OWNER, OK_MANAGER, OK_TYPES, REVOKE_OK, SR2, U_WRITER},
    'V1': {REVOKE_ORIGIN, U_SA4_ORDER},
    'V2': {REVOKE_PROJECTION, U_SA4_ORDER},
    'A2': {GRANTEE, REVOKE_TOKENS},
    'A1': {STANDING, INERT, REMOVED, BEARER, CLAUSE3, CLAUSE4, CAP, CAP_EXPIRED, CEILING, HORIZON, DUPLICATE, TOKENS,
           LOST, REVOKE_ORIGIN, REVOKE_PROJECTION, REVOKE_STANDING, REVOKE_TOKENS, Q7_HOLDERS, Q7_EXACT, Q7_HORIZON,
           Q7_EXPIRED, Q7_RACE, Q7_UNHELD} | Q7_EDITS,
}

IGNORED = ('.git', 'graphify-out', 'node_modules', 'dist', 'coverage', '__pycache__', '.pytest_cache')


def once(text, anchor, replacement):
    count = text.count(anchor)
    if count != 1:
        raise SystemExit(f'anchor matched {count} times, expected 1: {anchor[:100]!r}')
    return text.replace(anchor, replacement, 1)


def apply(edits, read):
    """Apply a control's edits to the texts `read` returns; answers {path: new text}."""
    texts = {}
    for path, anchor, replacement in edits:
        texts[path] = once(texts.get(path, read(path)), anchor, replacement)
    return texts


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
    return url


def run_suites(copy, out, label):
    report = out / f'{label}.json'
    command = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
               '--runTestsByPath', *SUITES, '--json', f'--outputFile={report}']
    with (out / f'{label}.log').open('w') as log:
        code = subprocess.run(command, cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=1800).returncode
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [a for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = ' '.join(str(f.get('message', '')) for f in result.get('testResults', []))
    return code, tests, re.sub(r'\x1b\[[0-9;]*m', '', suite_messages)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--only', help='comma-separated control ids to run (the full table is still checked)')
    args = parser.parse_args()

    for control in CONTROLS:
        apply(control[3], lambda path: (ROOT / path).read_text())
    ids = [c[0] for c in CONTROLS]
    if len(set(ids)) != len(ids):
        raise SystemExit('two controls share an id')
    if set(ids) != set(MUST_FAIL):
        raise SystemExit(f'controls and must-fail sets differ: {sorted(set(ids) ^ set(MUST_FAIL))}')
    sets = [frozenset(MUST_FAIL[i]) for i in ids]
    if len(set(sets)) != len(sets) or any(not s for s in sets):
        raise SystemExit('every control must declare a non-empty must-fail set that no other control shares')
    for name in ('clause 1', 'clause 2', 'clause 3(a)', 'clause 3(b)', 'clause 3(d)', 'clause 4', 'clause 5', 'clause 6',
                 'clause 11', 'clause 12', 'E483 edit 1', 'E483 answer 1', 'E483 answer 2', 'SA-4', 'ceiling',
                 'Q7 exact source', 'Q7 horizon', 'Q7 locks'):
        if not any(c[1] == name for c in CONTROLS):
            raise SystemExit(f'control {name} has no red mutation')
    selected = CONTROLS
    if args.only:
        wanted = set(args.only.split(','))
        unknown = wanted - set(ids)
        if unknown:
            raise SystemExit(f'unknown control ids: {sorted(unknown)}')
        selected = [c for c in CONTROLS if c[0] in wanted]
    if args.describe:
        print(json.dumps([{'id': c[0], 'control': c[1], 'reintroduces': c[2], 'files': sorted({e[0] for e in c[3]}),
                           'mustFail': sorted(MUST_FAIL[c[0]])} for c in selected], indent=2))
        print(f'{len(selected)} controls, every anchor found exactly once, every must-fail set distinct')
        return

    require_disposable_database()
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='steward-grant-drill-'))
    receipts = []
    closure_green = False
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        code, tests, _ = run_suites(copy, out, 'baseline')
        titles = [t['title'] for t in tests]
        if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
            raise SystemExit('baseline is not green')
        if len(set(titles)) != len(titles):
            raise SystemExit('two tests share a title, so a declared title would not name one test')
        for control_id, must_fail in MUST_FAIL.items():
            if not set(must_fail) <= set(titles):
                raise SystemExit(f'{control_id}: a declared test is absent from the suites: {sorted(set(must_fail) - set(titles))}')
        print(f'baseline green: {len(titles)} tests', flush=True)

        for control_id, control, reintroduces, edits, _ in selected:
            must_fail = MUST_FAIL[control_id]
            originals = {path: (copy / path).read_text() for path in {e[0] for e in edits}}
            for path, text in apply(edits, lambda p: originals[p]).items():
                (copy / path).write_text(text)
            try:
                code, tests, suite_messages = run_suites(copy, out, f'control-{control_id}')
            finally:
                for path, text in originals.items():
                    (copy / path).write_text(text)
            failed = {t['title'] for t in tests if t['status'] == 'failed'}
            messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(
                m for t in tests if t['status'] == 'failed' for m in t.get('failureMessages', [])))
            semantic = code != 0 and sorted(t['title'] for t in tests) == sorted(titles) and failed == set(must_fail) \
                and all('expect(' in '\n'.join(t.get('failureMessages', [])) for t in tests if t['status'] == 'failed') \
                and not re.search(r'TS\d{4}|SyntaxError|Test suite failed to run|Exceeded timeout|ECONNREFUSED',
                                  messages + suite_messages)
            receipts.append({'control': control_id, 'controlName': control, 'reintroduces': reintroduces,
                             'files': sorted(originals), 'mustFail': sorted(must_fail), 'failed': sorted(failed),
                             'red': semantic})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if semantic else 'MISS'} {control_id} [{control}] {reintroduces} -> {len(failed)} failed", flush=True)
            if not semantic:
                print(f'   expected {sorted(must_fail)}\n   failed   {sorted(failed)}', flush=True)

        code, tests, _ = run_suites(copy, out, 'closure')
        closure_green = code == 0 and all(t['status'] == 'passed' for t in tests) and sorted(t['title'] for t in tests) == sorted(titles)
        print(f"closure baseline {'green' if closure_green else 'NOT GREEN'}", flush=True)
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        after = fingerprints(ROOT)
        (out / 'source-closure.json').write_text(json.dumps({
            'sourceUnchanged': before == after, 'copyRemoved': not copy.exists(), 'controls': len(receipts),
        }, indent=2))
    if before != fingerprints(ROOT):
        raise SystemExit('the source tree changed during the drill')
    misses = [r['control'] for r in receipts if not r['red']]
    if misses or not closure_green:
        raise SystemExit(f'controls that did not fail at their declared assertions: {misses}; closure green: {closure_green}')
    print(f'all {len(receipts)} controls red at their declared assertions; closure green; source unchanged')


if __name__ == '__main__':
    main()
