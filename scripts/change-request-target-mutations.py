#!/usr/bin/env python3
"""Mutation drill for the universal change request, train T2: slice S4's
identity targets, slice S5's object targets and slice S6's lifetimes and
notices (card 9ce0b0b0; design ratified by owner ruling E325).

Each control below edits ONE literal anchor in a disposable copy of the tree,
runs its section's suite - `backend/src/__tests__/changeRequestTargetsLive.test.ts`
(S4) or `backend/src/__tests__/changeRequestObjectTargetsLive.test.ts` (S5) -
against a REAL disposable PostgreSQL through the production router (and, for
S4, the MCP ingress), and requires that suite to go red at EXACTLY the
predeclared set of tests, for an assertion (not a compile error, a timeout or
a crashed fixture). Every control reddens a different set, so no two controls
can be satisfied by one assertion.

The controls withdraw, one at a time, what the design binds S4 to:
  1. section 5.5 (c): the principal whose role or status changes no longer
     counts as the target principal, so its own Account decides it;
  2. section 5.5 (c): the holder of a revoked credential no longer counts;
  3. section 5.5 (d): a warrant's holder no longer counts, so the Account it
     sits under decides the warrant;
  4. section 5.1 (5): the decider's own role is no longer the issuer of an
     elevated role (an operator gives admin);
  5. section 3 / Q31 (a): a disable no longer revokes the stored login sessions;
  6. section 3 / 7.4: a disable no longer lapses the requests naming the
     Account as grantee;
  7. section 3 / Q31 (a): the direct door stays shallow (the cascade runs on
     the request door only), so the two doors are not one seam;
  8. section 5.1 (4): identity.create and identity.status are decided by an
     administrator, not by a root session alone;
  9. section 6: the stale check no longer reads a principal's role;
 10. section 6: the stale check no longer reads a warrant's status;
 11. section 5.4: a role narrows sideways (same class, another role);
 12. section 5.4: a warrant cap widens at decide;
 13. section 3 (AZ-A13 clause 9d): a warrant pin is loosened through a request;
 14. section 4.1 row 4: an ordinary user asks for a role on another principal
     of its own subtree;
 15. section 3: the decided role is not published to the read caches after
     COMMIT, so it does not bite on the next request;
 16. section 5.3: the warrant a decision creates no longer carries the
     decision's step-up as its evidence;
 17. section 7.1: the principal.create row of a decided identity.create loses
     the decision ledger.
The S5 controls withdraw, one at a time, what the design binds S5 to (each
"decider standing dropped" or "evidence forged" is a control on its executor):
 18. section 5.5 (d): the principal an object change puts on the object (a
     default Verifier, a Shepherd) is not named, so it decides the change;
 19-24. section 5.1 (5): the decider's own reach on the object is not checked
     for phase.goal, task.roles, task.access, project.default_verifier,
     report.visibility and report.account_owner (its entry dropped), so a
     person owner whose role cannot act on the object applies it;
 25. section 5.1: an object change is applied without the deciding session's
     own facts, under a stand-in authority;
 26. section 5.2: a person owner decides a Project's move into a Group;
 27. section 5.3: the Group transfer seam accepts forged decision evidence;
 28. section 5.3: the Charter gate (i) accepts forged decision evidence;
 29. section 4.1 row 3: task.account_owner reaches the owner tier;
 30. section 3: a task-bound Report's account owner is filed;
 31. section 3: task.roles holders are not re-checked at decide;
 32. section 3: the access apply loses its audit_events row;
 33. section 3: a closed-to-closed Report label is requested;
 34. section 6: the stale check no longer compares the object's state;
 35. section 6: the stale check no longer re-derives the object's owner;
 36. E311: the Phase default-Verifier route conceals a caller who reads the
     Phase instead of answering it by name;
 37. E311: the Project default-Verifier route refuses a write-grantee at the
     point stage instead of by name;
 38. section 5.2: a Group owner decides a Group-owned Project's move;
 39-40. section 5.3: the Group transfer seam and the Charter gate (i) take
     another decider's consumed decision token as evidence;
 41-43. section 3: the new Report executor moves a Report to a Connector, moves
     a task-bound Report, and moves a Report whose owner moved after the decision
     read it;
 44. section 4.1 row 3: an ordinary user files an object target on an object it
     reads but does not own (the same guard keeps task.account_owner off the
     owner tier, so its own Task's owner and the preview redden with it);
 45. section 2.1: an object target carries a grantee;
 46-48. section 5.1 (5): the decider's own reach on the object is not checked
     for phase.default_verifier, phase.access and charter.revision (its entry
     dropped); for charter.revision the Charter act's own gate still refuses
     the decider by its own code, so the control pins that the reach check
     runs first.
The S6 controls withdraw, one at a time, what the design binds S6 to (sections
7.4 and 9.5), each measured on `backend/src/__tests__/changeRequestLifetimesLive.test.ts`:
 49. section 7.4: the date revert runs before its date;
 50. section 7.4: the expired-row deletion reaches a row no approval made;
 51. section 7.4: the expired-row deletion reaches a row that has not expired;
 52. section 7.4: the compartment revert removes a row its decision did not write;
 53. section 7.4: the writer-list revert removes nothing;
 54. section 7.4 row 1: the terminal reaper leaves a task-bound change alone;
 55. section 7.4 row 1: the terminal reaper leaves a collected credential live;
 56. section 9.5: the decision notice reaches every Account's endpoint;
 57. section 9.5: the decision notice reaches the filing Connector, not its Account;
 58. section 9.5: a denial sends no notice;
 59. section 7.4: a revert is never stamped, so it repeats.
Round 2 (the lifetime choice, sections 5.4 and 7.4, Q11 (a)), on the same suite:
 60. section 7.4 row 1: a change decided until-task is not reverted at its terminal;
 61. section 7.4 row 2: a role changed since is restored anyway;
 62. section 7.4 row 2: the role revert restores nothing;
 63. section 7.4 row 2: identity.role leaves the date sweep;
 64. section 5.4: the decide form preselects the natural choice over the filed one;
 65. section 5.4: the decider drops the task bound (a wider lifetime);
 66. section 9.1: the MCP filing drops its lifetime field;
 67. section 2.1: the filing ignores the requester's lifetime;
 68. Q11 (a): the decide ignores the decider's lifetime;
 69. section 9.5: the decision notice is held to the loop guard's floor;
 70. section 7.4: a dated role is admitted for a change that is not a widening.
The S7 controls (GROUP_CONTROLS) withdraw, one at a time, what the design binds
S7 to (sections 3, 4.1, 5.1, 5.3, 5.4, 5.5, 6, 7.1, 7.4 and 12 Q13, Q14), each
measured on `backend/src/__tests__/changeRequestGroupTargetsLive.test.ts`.
The S8 controls (PLUGIN_CONTROLS) withdraw, one at a time, what the design binds
S8 to (sections 3, 4.1, 4.2, 5.4, 6, 7.2 and 7.4, E313), each measured on
`backend/src/__tests__/changeRequestPluginTargetLive.test.ts`.
The source tree is never edited: its bytes are fingerprinted before and after.

Usage (from the repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \\
    python3 scripts/change-request-target-mutations.py --output-dir /tmp/change-request-target-drill
  python3 scripts/change-request-target-mutations.py --describe   # checks every anchor, no database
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
SUITE = 'src/__tests__/changeRequestTargetsLive.test.ts'
OBJECT_SUITE = 'src/__tests__/changeRequestObjectTargetsLive.test.ts'
SERVICE = 'backend/src/services/ChangeRequestService.ts'
TARGETS = 'backend/src/utils/changeTargets.ts'
TARGET_TABLE = 'backend/src/utils/changeTargetTable.ts'


def table_control(label, target_type, old, new, must_fail):
    """A control on one row of the target table, whose `decider:` line is the live rule.

    The row is read from the file as it is (from its `type:` line to its `decider:` line) and used
    as the anchor, so the anchor is exact by construction; the control names the fragment of that
    line it removes or changes, and fails to load if the row no longer carries it.
    """
    text = (ROOT / TARGET_TABLE).read_text()
    row = re.search(r"    type: '%s',\n(?:    [^\n]*\n)*?    decider: \{[^\n]*\},\n" % re.escape(target_type), text)
    if not row or old not in row.group(0).splitlines()[-1]:
        raise SystemExit("the table row of %s no longer carries %r on its decider line" % (target_type, old))
    return (label, TARGET_TABLE, row.group(0), row.group(0).replace(old, new, 1), must_fail)

# The two contiguous table rows (identity.create, identity.status) whose decider is a root session.
IDENTITY_ROOT_ROWS = (
    "    actIds: ['PR1'],\n"
    "    filerTier: 'administrator',\n"
    "    decider: { tier: 'root' },\n"
    "    storedSession: false,\n"
    "    objectType: 'principal',\n"
    "    fields: ['handle', 'displayName', 'kind', 'role'],\n"
    "    narrowableFields: [],\n"
    "    selfDecision: {\n"
    "      mode: 'admin_step_up_only',\n"
    "      caseC: 'none',\n"
    "    },\n"
    "    built: true,\n"
    "    summary: 'Create a new Account principal',\n"
    "  },\n"
    "  {\n"
    "    type: 'identity.status',\n"
    "    family: 'identity',\n"
    "    actIds: ['PR2'],\n"
    "    filerTier: 'administrator',\n"
    "    decider: { tier: 'root' },\n"
)
PRINCIPALS = 'backend/src/services/PrincipalService.ts'
APPROVALS = 'backend/src/services/ApprovalService.ts'
TRANSFER = 'backend/src/services/GroupOwnershipTransfer.ts'
CHARTER = 'backend/src/services/CharterService.ts'
REPORT_OWNER = 'backend/src/services/ReportAccountOwnershipService.ts'
POINT = 'backend/src/middleware/sharedAuthorization.ts'
LIFETIME_SUITE = 'src/__tests__/changeRequestLifetimesLive.test.ts'
REVERT = 'backend/src/services/ChangeRevertService.ts'
REAPER = 'backend/src/utils/accessRequestTerminal.ts'
WRITERS = 'backend/src/services/KnowledgeSharedWriterService.ts'
ENDPOINTS = 'backend/src/services/NotificationEndpointService.ts'
LIFETIME = 'backend/src/services/ChangeLifetime.ts'
REGISTRY = 'backend/src/mcp/registry.ts'
GROUP_SUITE = 'src/__tests__/changeRequestGroupTargetsLive.test.ts'

# The tests each control must turn red, by title (assertionResults[].title).
I1 = ('I1: a viewer asks for its own role on the session door; an administrator decides with one step-up and the role bites on the'
      ' next request')
I2 = "I2: an ordinary user asks for its own Account's role only, within ceiling class 2; every refusal is named and files nothing"
I3 = ('I3: an elevated role is decided only by an admin issuer: an operator is refused DECIDER_CEILING_EXCEEDED without spending its'
      ' step-up; root applies it')
I4 = 'I4: the decider narrows a role to a lower one, never a higher or a sideways one'
I5 = ("I5: the target principal's own Account never changes its own role: root's case (c) is lifted, and the role act refuses"
      " SELF_ROLE_CHANGE_REFUSED with the token unused; another root decides")
I6 = 'I6: a role changed after filing lapses the request TARGET_CHANGED and applies nothing'
I7 = 'I7: identity.create is filed by an administrator and created by a root session only, with the decision on principal.create'
I8 = ('I8: identity.status on the direct door: a disable revokes the stored login sessions in the same act, and an enable leaves them'
      ' revoked')
I9 = 'I9: identity.status on the request door: an administrator files, a root session alone decides, and the same seam cascades'
I10 = ("I10: credential.revoke: an administrator revokes another principal's credential by request; the holder's root Account"
       " decides it as a self-approval")
I11 = ('I11: identity.status on the direct door: a disable lapses the PENDING requests naming the Account as grantee, and nothing'
       ' else')
W1 = ('W1: warrant.create filed over MCP writes no warrant (R9:187: MCP files, never mutates /warrants); the decider creates it with'
      ' the decision step-up')
W2 = ("W2: a warrant on a holder under the decider's root Account is decided by it as a self-approval (section 5.5 (d) lifted);"
      " a holder outside the filer's subtree is answered as absent")
W3 = 'W3: warrant.edit is narrowed (a lower cap, never a higher one) and applied in place'
W5 = 'W5: a warrant whose status changed after filing lapses the request TARGET_CHANGED'
W6 = 'W6: a warrant pin is never loosened through a request, and a warrant edit names only the editable fields'
P1 = 'P1: the preview names the identity targets, who may decide them, and writes nothing'

# Slice S5, changeRequestObjectTargetsLive.test.ts.
O3 = "O3: a move into a Group is decided by root or an administrator only; the Group transfer takes the decision's ONE step-up as its evidence"
O4 = "O4: forged evidence is refused by the Group transfer seam: an unconsumed token, or another decider's, answers STEP_UP_REQUIRED"
O5 = 'O5: task.account_owner is filed and decided by root or an administrator; an ordinary user, even its owner, has no standing to ask'
O6 = 'O6: report.account_owner moves a standalone Report through the new executor; a task-bound Report and a Connector owner are refused at filing'
V2A = "V2a: E311's 403 binds the Project default-Verifier route for a non-owner write-grantee, through the lifted seam"
V2B = "V2b: E311's 403 binds the Phase default-Verifier route for a caller who reads the Phase; a Group value is refused at filing"
V4 = 'V4: task.roles re-checks its holders at decide: a Verifier disabled after filing is refused and nothing is applied'
G2 = "G2: on a Group-owned Project the Group's owner approves the Charter through gate (i) with the decision's step-up; forged evidence is refused"
A1 = 'A1: task.access is applied by an administrator with its first audit_events row beside the trigger ledger'
A2 = 'A2: phase.access is applied by an administrator with its first audit_events row'
A3 = 'A3: report.visibility requests only the opening transition; a closed Report opened by request is read by every authenticated principal'
CEILING = " a person owner whose role cannot act on the object at the direct door's action is refused DECIDER_CEILING_EXCEEDED, its step-up unspent"
R1, R2, R3, R4, R5, R6, R13, R14, R15 = (f'{name}:{CEILING}' for name in (
    'R1 phase.goal', 'R2 task.roles', 'R3 task.access', 'R4 project.default_verifier', 'R5 report.visibility', 'R6 report.account_owner',
    'R13 phase.default_verifier', 'R14 phase.access', 'R15 charter.revision'))
R7 = "R7: a decision that does not carry the deciding session's own facts applies nothing"
R8 = ('R8: the administrator a change puts on the object decides it as a self-approval (section 5.5 (d) lifted): a named default'
      ' Verifier, a named Shepherd')
R9 = 'R9: a stale preview never applies: an object whose state moved after filing lapses the request TARGET_CHANGED'
R10 = 'R10: a stale preview never applies: an object whose OWNER moved after filing lapses the request, so a former owner never decides it'
O4B = ("O4b: the Group transfer seam takes evidence only for its own decider: another person's consumed decision token answers"
       ' STEP_UP_REQUIRED')
O7 = 'O7: a Group-owned Project moved to a person is decided by root or an administrator; its Group owner has no tier here'
O8A = 'O8a: the Report executor moves a Report to an active human Account only'
O8B = 'O8b: the Report executor never moves a task-bound Report'
O8C = 'O8c: the Report executor refuses a move whose current owner is not the one the decision approved against'
G2B = ("G2b: the Charter gate (i) takes evidence only for its own decider: another person's consumed decision token answers"
       ' STEP_UP_REQUIRED')
R11 = 'R11: an ordinary user who reads an object but does not own it has no standing to ask for its object targets'
R12 = 'R12: an object target names its object and no grantee'
P1O = ('P1: the preview names the object targets for each object, who may decide them, and writes nothing; an unreadable object answers as'
       ' an absent one')

# (name, file, anchor, replacement, the exact set of tests that must fail)
CONTROLS = [
    ('section 5.5 (c): the principal whose role or status changes is not the target principal', SERVICE,
     "      : targetType === 'credential.issue' || (PRINCIPAL_TARGETS as readonly string[]).includes(targetType) ? row.target_id\n",
     "      : targetType === 'credential.issue' || ((PRINCIPAL_TARGETS as readonly string[]).includes(targetType) && targetType.length < 0)"
     " ? row.target_id\n",
     {I1, I5}),
    ("section 5.5 (c): a revoked credential's holder is not the target principal", SERVICE,
     "    const holder = targetType === 'credential.scopes' || targetType === 'credential.revoke' ? before.holderPrincipalId\n",
     "    const holder = targetType === 'credential.scopes' ? before.holderPrincipalId\n",
     {I10}),
    ("section 5.5 (d): a warrant's holder is not named by the change", SERVICE,
     "      if (warrantHolderRoot) named.push({ id: warrantHolderRoot, case: 'd' });\n",
     "      if (warrantHolderRoot && warrantHolderRoot.length < 0) named.push({ id: warrantHolderRoot, case: 'd' });\n",
     {W1, W2}),
    ("section 5.1 (5): the decider's own role is not the issuer of the role it gives", SERVICE,
     "    const deciderRole = resolveActorRole({ handle: String(deciderRow?.handle ?? ''), principalRole: deciderRow?.role ?? null });\n",
     "    const deciderRole = String('admin') || resolveActorRole({ handle: String(deciderRow?.handle ?? ''), principalRole: deciderRow?.role ?? null });\n",
     {I1, I3}),
    ('section 3, Q31 (a): a disable no longer revokes the stored login sessions', PRINCIPALS,
     "        sessionsRevoked = await loginSessionService.revokeAllForPrincipal(principal.id, 'disabled_user', null, client);\n",
     "        sessionsRevoked = 0; void loginSessionService;\n",
     {I8, I9}),
    ('sections 3 and 7.4: a disable no longer lapses the requests naming the Account as grantee', PRINCIPALS,
     "        lapsedApprovalIds = await lapseApprovalsForDisabledGrantee(client, principal.id, input.actor);\n",
     "        lapsedApprovalIds = []; void lapseApprovalsForDisabledGrantee;\n",
     {I9, I11}),
    ('section 3, Q31 (a): the direct door stays shallow, so the two doors are not one seam', PRINCIPALS,
     "      const disabledNow = changedFields.includes('status') && principal.status === 'disabled';\n",
     "      const disabledNow = changedFields.includes('status') && principal.status === 'disabled' && input.metadata !== undefined;\n",
     {I8, I11}),
    # The root-only list in changeTargets.ts is only the fallback for a target the table does not
    # define; both targets are defined, so the live rule is the table row's decider tier.
    ('section 5.1 (4): identity.create and identity.status are decided by an administrator', TARGET_TABLE,
     IDENTITY_ROOT_ROWS,
     IDENTITY_ROOT_ROWS.replace("decider: { tier: 'root' }", "decider: { tier: 'administrator' }"),
     {I7, I9, P1}),
    ("section 6: the stale check no longer reads a principal's role", SERVICE,
     "      if ((now.role ?? null) !== (before.role === undefined ? (now.role ?? null) : before.role)) return 'its role changed';\n",
     "",
     {I6}),
    ("section 6: the stale check no longer reads a warrant's status", SERVICE,
     "      if (String(locked.row.status) !== String(before.status)) return 'its status changed';\n",
     "",
     {W5}),
    ('section 5.4: a role narrows sideways', SERVICE,
     "      if (role !== requested.role && roleRank(role) >= roleRank(requested.role)) {\n",
     "      if (role !== requested.role && roleRank(role) > roleRank(requested.role)) {\n",
     {I4}),
    ('section 5.4: a warrant cap widens at decide', SERVICE,
     "        if (ceiling !== null && value > Number(ceiling)) throw narrows(",
     "        if (ceiling !== null && value < 0) throw narrows(",
     {W3}),
    ('section 3, AZ-A13 clause 9d: a warrant pin is loosened through a request', SERVICE,
     "      if (target.classification.moves.transportPin === 'up') {\n",
     "      if (target.classification.moves.transportPin === 'down') {\n",
     {W6}),
    ('section 4.1 row 4: an ordinary user asks for a role on another principal of its own subtree', SERVICE,
     "    if (ctx.tier === 'user' && lower(String(row.id)) !== lower(ctx.accountId)) {\n",
     "    if (ctx.tier === 'user' && lower(String(row.id)) === 'never') {\n",
     {I2}),
    ('section 3: the decided role is not published to the read caches after COMMIT', APPROVALS,
     "      if (typeof afterCommit === 'function') afterCommit();\n",
     "      void afterCommit;\n",
     {I1}),
    ("section 5.3: the warrant a decision creates loses the decision's step-up as its evidence", SERVICE,
     "        stepUp: input.stepUp, auditMetadata: ledger,\n",
     "        stepUp: null, auditMetadata: ledger,\n",
     {W1}),
    ('section 7.1: the principal.create row of a decided identity.create loses the decision ledger', SERVICE,
     "        metadata: { ...ledger, requestKind: 'change', kind: created.kind, handle: created.handle, role: created.role },\n",
     "        metadata: { requestKind: 'change', kind: created.kind, handle: created.handle, role: created.role },\n",
     {I7}),
    # Administrator self-approval (owner rulings E625-E627): with case (c) lifted for root, the role act's own refusal is
    # what keeps an administrator from changing her own role by request.
    ("administrator self-approval: the role act no longer refuses its issuer's own role", 'backend/src/services/PrincipalRoleService.ts',
     "  if (issuer.principalId && issuer.principalId.toLowerCase() === target.id.toLowerCase()) {\n",
     "  if (issuer.principalId && issuer.principalId.toLowerCase() === target.id.toLowerCase() && target.id.length < 0) {\n",
     {I5}),
]

# Slice S5: (name, file, anchor, replacement, the exact set of tests of OBJECT_SUITE that must fail)
OBJECT_CONTROLS = [
    ('section 5.5 (d): the principal an object change puts on the object is not named by it', SERVICE,
     "        if (typeof value === 'string' && UUID_PATTERN.test(value)) { named.push({ id: value, case: 'd' }); groups.push(value); }\n",
     "        if (typeof value === 'string' && UUID_PATTERN.test(value) && value.length < 0) { named.push({ id: value, case: 'd' }); groups.push(value); }\n",
     {R8}),
    table_control("section 5.1 (5): the decider's reach on a Phase goal is not checked", 'phase.goal', ", objectAction: 'write'", '', {R1}),
    table_control("section 5.1 (5): the decider's reach on a Task's roles is not checked", 'task.roles', ", objectAction: 'shepherd'", '', {R2}),
    table_control("section 5.1 (5): the decider's reach on a Task's access is not checked", 'task.access', ", objectAction: 'admin'", '', {R3}),
    table_control("section 5.1 (5): the decider's reach on a Project's default Verifier is not checked", 'project.default_verifier', ", objectAction: 'write'", '', {R4}),
    table_control("section 5.1 (5): the decider's reach on a Report's visibility is not checked", 'report.visibility', ", objectAction: 'write'", '', {R5}),
    table_control("section 5.1 (5): the decider's reach on a Report's account owner is not checked", 'report.account_owner', ", objectAction: 'write'", '', {R6}),
    ("section 5.1: an object change is applied without the deciding session's own facts, under a stand-in authority", SERVICE,
     "    const request = input.deciderRequest;\n",
     "    const request: ChangeDeciderRequest | undefined = input.deciderRequest ?? {\n"
     "      authorization: { authenticated: true, principalId: input.deciderPrincipalId, handle: actor.handle, role: 'admin', scopes: ['root'] },\n"
     "      principalId: input.deciderPrincipalId, handle: actor.handle, authMethod: 'session', principalRole: 'admin', sessionRole: null,\n"
     "      scopes: ['root'], sessionId: null, credentialId: null,\n"
     "    } as ChangeDeciderRequest;\n",
     {R7}),
    ("section 5.2: a person owner decides a Project's move into a Group", SERVICE,
     "      if (spec.requested?.ownerKind === 'group') {\n",
     "      if (spec.requested?.ownerKind === 'never') {\n",
     {O3}),
    table_control("section 5.2: a Group owner decides a Group-owned Project's move", 'project.owner',
                  ', personOwnerOnly: true', ', personOwnerOnly: false', {O7}),
    ('section 5.3: the Group transfer seam accepts another decider\'s evidence', TRANSFER,
     "      if (String(decision.deciderPrincipalId).toLowerCase() !== String(principalId).toLowerCase()) {\n",
     "      if (String(decision.deciderPrincipalId).toLowerCase() === 'never') {\n",
     {O4B}),
    ('section 5.3: the Charter gate (i) accepts another decider\'s evidence', CHARTER,
     "      if (String(decisionEvidence.deciderPrincipalId).toLowerCase() !== String(actorId).toLowerCase()) {\n",
     "      if (String(decisionEvidence.deciderPrincipalId).toLowerCase() === 'never') {\n",
     {G2B}),
    ('section 3: the Report executor moves a Report to a Connector', REPORT_OWNER,
     "    const problem = reportOwnerProblem(target);\n",
     "    const problem = target?.kind === 'never' ? reportOwnerProblem(target) : null;\n",
     {O8A}),
    ('section 3: the Report executor moves a task-bound Report', REPORT_OWNER,
     "    if (report.origin === 'task-report' || report.source_task_id) {\n",
     "    if ((report.origin === 'task-report' || report.source_task_id) && report.id === 'never') {\n",
     {O8B}),
    ('section 3: the Report executor moves a Report whose owner moved', REPORT_OWNER,
     "    if (previous !== expected) {\n",
     "    if (previous !== expected && expected === 'never') {\n",
     {O8C}),
    ('section 4.1 row 3: an ordinary user files an object target on an object it does not own', SERVICE,
     "    const needsOwner = objectTarget || !selfGrantee || (target.targetType === 'knowledge.compartment' && target.operation === 'write');\n",
     "    const needsOwner = !selfGrantee || (target.targetType === 'knowledge.compartment' && target.operation === 'write');\n",
     {R11, O5, P1O}),
    ('section 2.1: an object target carries a grantee', SERVICE,
     "      || S4_TARGET_TYPES.includes(targetType) || S5_TARGET_TYPES.includes(targetType);\n",
     "      || S4_TARGET_TYPES.includes(targetType);\n",
     {R12}),
    ('section 5.3: the Group transfer seam accepts forged decision evidence', TRANSFER,
     "      await assertDecisionEvidence(client, decision);\n", "      void assertDecisionEvidence;\n", {O4}),
    ('section 5.3: the Charter gate (i) accepts forged decision evidence', CHARTER,
     "      await assertDecisionEvidence(executor, decisionEvidence);\n", "      void assertDecisionEvidence;\n", {G2}),
    table_control('section 4.1 row 3: task.account_owner reaches the owner tier', 'task.account_owner',
                  "tier: 'administrator' }", "tier: 'administrator', admitsOwnerTier: true }", {O5, P1O}),
    ("section 3: a task-bound Report's account owner is filed", SERVICE,
     "        if (report?.origin === 'task-report' || report?.source_task_id) {\n"
     "          throw refuse(422, 'REPORT_TASK_BOUND', 'a task-bound Report is never account-owned: it belongs to its Task', 'target', '3',\n",
     "        if ((report?.origin === 'task-report' || report?.source_task_id) && report === null) {\n"
     "          throw refuse(422, 'REPORT_TASK_BOUND', 'a task-bound Report is never account-owned: it belongs to its Task', 'target', '3',\n",
     {O6}),
    ('section 3: task.roles holders are not re-checked at decide', SERVICE,
     "      if (problem) throw refuse(problem.status, problem.code, problem.message, 'target', '7.1', 'the roles route admits the holders at decide');\n",
     "      void problem;\n",
     {V4}),
    ('section 3: the access apply loses its audit_events row', SERVICE,
     "        action: `${type}.access.set`, actor, resourceType: type, resourceId: targetId,\n",
     "        action: `${type}.access.unset`, actor, resourceType: type, resourceId: targetId,\n",
     {A1, A2}),
    ('section 3: a closed-to-closed Report label is requested', SERVICE,
     "      if (!OPEN_REPORT_VISIBILITY.includes(change.visibility) || OPEN_REPORT_VISIBILITY.includes(String(before.visibility))) {\n",
     "      if (OPEN_REPORT_VISIBILITY.includes(String(before.visibility))) {\n",
     {A3}),
    ("section 6: the stale check no longer compares the object's state", SERVICE,
     "      if (stableJson(now) !== stableJson(before)) return 'its state differs from the one the request was filed against';\n",
     "", {R9}),
    ("section 6: the stale check no longer re-derives the object's owner", SERVICE,
     "      if (JSON.stringify(located.objects.map((o) => o.ownerIds)) !== JSON.stringify(filedOwners)) return \"the object's owner changed\";\n",
     "      void located;\n", {R10}),
    ('E311: the Phase default-Verifier route conceals a caller who reads the Phase', POINT,
     "      res.locals[DEFAULT_VERIFIER_POINT_REFUSED] = true;\n      next();\n      return;\n",
     "      void DEFAULT_VERIFIER_POINT_REFUSED;\n",
     {V2B}),
    ('E311: the Project default-Verifier route refuses a write-grantee at the point stage', POINT,
     "    && ((tail.length === 1 && (tail[0] === 'default-verifier' || tail[0] === 'default-shepherd'))\n"
     "      || (tail.length === 2 && tail[0] === 'default-role-profiles'))) action = 'write';\n",
     "    && ((tail.length === 1 && (tail[0] === 'default-verifier' || tail[0] === 'default-shepherd'))\n"
     "      || (tail.length === 2 && tail[0] === 'default-role-profiles'))) action = 'admin';\n",
     {V2A}),
    table_control("section 5.1 (5): the decider's reach on a Phase's default Verifier is not checked", 'phase.default_verifier', ", objectAction: 'write'", '', {R13}),
    table_control("section 5.1 (5): the decider's reach on a Phase's access is not checked", 'phase.access', ", objectAction: 'admin'", '', {R14}),
    table_control("section 5.1 (5): the decider's reach on a Charter revision is checked first", 'charter.revision', ", objectAction: 'write'", '', {R15}),
]

# Slice S6, changeRequestLifetimesLive.test.ts.
LT_L1 = 'L1: grant.rows reverts at its date: its rows are deleted with a system grant.revoke and the request is stamped once'
LT_L2 = 'L2: knowledge.compartment reverts at its date: exactly the rows the decision wrote are removed, audited, and stamped'
LT_L3 = ('L3: knowledge.shared_writer reverts at its date: the writer row leaves as the list expiry removes one, and the request is'
         ' stamped')
LT_L4 = 'L4: two sweeps at once revert one due request once (row lock, stamp written once)'
LT_L5 = ('L5: an expired approval-made grant row of the legacy grant kind is deleted with a system audit; nothing else is'
         ' deleted')
LT_T1 = ('T1: a grant.rows change filed for a task is revoked when the task completes, stamped with path terminal; a second'
         ' completion does nothing')
LT_T2 = 'T2: credential.issue for a task: a collected credential is revoked at the terminal; an approved one not yet collected lapses'
LT_N1 = "N1: a bearer-filed change dispatches ZERO approval.requested and ZERO approval.decided webhooks"
LT_N2 = 'N2: denied and refused session-filed changes dispatch ZERO approval.decided webhooks (E1085)'
LT_P1 = 'P1: REST bearer status, REST session read and MCP status show the same revert; a stranger is answered not found on each'
LT_R1 = 'R1: identity.role until-date: the date revert restores the previous role while the approved one is held, once'
LT_R2 = 'R2: identity.role until-date: a role changed since is left as it is, and the revert records why, once'
LT_R3 = 'R3: the filing refuses a lifetime its target does not admit, on both doors, and files nothing'
LT_R4 = 'R4a: the decider sees the filed lifetime preselected, on the point read and on the hub'
LT_R4B = 'R4b: the decider may only narrow the lifetime: a wider one is refused with its step-up unspent; the filed one applies'
LT_R4C = LT_R4B
LT_R5 = "R5: a compartment decided until-task by the decider's choice is reverted at the task's terminal; one decided until-date stays"
LT_R6 = "R6: identity.role until-task: the task's terminal restores the previous role, once"
LT_R7 = 'R7: the lifetime field reads the same over REST and MCP: filed alike, refused alike, offered alike in the preview'
LT_R8 = 'R8: E1085 delivers non-approval task.stuck exception webhooks while blocking approval.decided webhooks'

# Slice S6: (name, file, anchor, replacement, the exact set of tests of LIFETIME_SUITE that must fail)
LIFETIME_CONTROLS = [
    ('section 7.4: the date revert runs before its date', REVERT,
     "  AND a.reverted_at IS NULL AND a.revert_at IS NOT NULL AND a.revert_at <= NOW()\n",
     "  AND a.reverted_at IS NULL AND a.revert_at IS NOT NULL AND a.revert_at <= NOW() + INTERVAL '1 hour'\n",
     {LT_L1}),
    ('section 7.4: the expired-row deletion reaches a row no approval made', REVERT,
     "          WHERE g.approval_id IS NOT NULL AND g.expires_at IS NOT NULL AND g.expires_at <= NOW()\n",
     "          WHERE g.expires_at IS NOT NULL AND g.expires_at <= NOW()\n",
     {LT_L5}),
    ('section 7.4: the expired-row deletion reaches a row that has not expired', REVERT,
     "          WHERE g.approval_id IS NOT NULL AND g.expires_at IS NOT NULL AND g.expires_at <= NOW()\n",
     "          WHERE g.approval_id IS NOT NULL AND g.expires_at IS NOT NULL\n",
     {LT_L1, LT_L5}),
    ('section 7.4: the compartment revert removes a row its decision did not write', REVERT,
     "        `DELETE FROM knowledge_compartment_grants WHERE approval_id = $1\n",
     "        `DELETE FROM knowledge_compartment_grants WHERE (approval_id = $1 OR approval_id IS NULL)\n",
     {LT_L2}),
    ('section 7.4: the writer-list revert removes nothing', WRITERS,
     "    const removed = await expireRowsLocked(client, source);\n    // A row decided",
     "    const removed: ExpiredRemoval[] = [];\n    // A row decided",
     {LT_L3}),
    ('section 7.4 row 1: the terminal reaper leaves a task-bound change alone', REAPER,
     "  const changeRows = related.rows.filter((row) => row.kind === 'change' && row.status !== 'pending');\n",
     "  const changeRows = related.rows.filter((row) => row.kind === 'never' && row.status !== 'pending');\n",
     {LT_T1, LT_T2, LT_R5, LT_R6}),
    ('section 7.4 row 1: the terminal reaper leaves a collected credential live', REVERT,
     "      if (row.status === 'collected' && typeof effect.credentialId === 'string') {\n",
     "      if (row.status === 'never' && typeof effect.credentialId === 'string') {\n",
     {LT_T2}),
    ('E1085: decidedNotice dispatches an approval.decided webhook to the requester endpoint', SERVICE,
     "  private async decidedNotice(_client: PoolClient, _approvalId: string, _requesterId: string, _targetType: string,\n"
     "    _outcome: 'approved' | 'denied' | 'fulfilled'): Promise<() => void> {\n"
     "    return () => {\n"
     "      emitDecisionWakeSignal();\n"
     "    };\n"
     "  }",
     "  private async decidedNotice(_client: PoolClient, _approvalId: string, _requesterId: string, _targetType: string,\n"
     "    _outcome: 'approved' | 'denied' | 'fulfilled'): Promise<() => void> {\n"
     "    const rows = (await _client.query(`SELECT target FROM notification_endpoints WHERE enabled AND kind = 'webhook' AND principal_id = $1`, [_requesterId])).rows;\n"
     "    return () => {\n"
     "      emitDecisionWakeSignal();\n"
     "      for (const r of rows) void fetch(String(r.target), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'approval.decided', objectType: 'approval', objectId: _approvalId }) }).catch(() => undefined);\n"
     "    };\n"
     "  }",
     {LT_N2, LT_R8}),
    ('section 7.4: a revert is never stamped, so it repeats', REVERT,
     "    const stamped = await client.query(\n      `UPDATE approvals SET reverted_at = NOW(), updated_at = NOW()\n"
     "        WHERE id = $1 AND status = 'approved' AND reverted_at IS NULL RETURNING id`, [approvalId]);\n"
     "    if (stamped.rows.length === 0) throw new Error('the change was reverted by another writer');\n",
     "",
     {LT_L1, LT_L2, LT_L3, LT_L4, LT_T1, LT_P1, LT_R1, LT_R2, LT_R6}),
    ('section 7.4 row 1: a change decided until-task is not reverted at its terminal', REVERT,
     "        || (decidedChoice(row) === 'until-task' && CHANGE_TASK_REVERT_TARGETS.includes(targetType));\n",
     "        || (decidedChoice(row) === 'never' && CHANGE_TASK_REVERT_TARGETS.includes(targetType));\n",
     {LT_R5, LT_R6}),
    ('section 7.4 row 2: a role changed since is restored anyway', REVERT,
     "    if ((current.role ?? null) !== approvedRole) {\n",
     "    if ((current.role ?? null) === 'never') {\n",
     {LT_R2}),
    ('section 7.4 row 2: the role revert restores nothing', REVERT,
     "    const updated = await principalService.updatePrincipal(principalId, { role: previousRole as string }, client as PoolClient);\n",
     "    const updated = await principalService.getPrincipalById(principalId);\n",
     {LT_R1, LT_R6}),
    ('section 7.4 row 2: identity.role leaves the date sweep', REVERT,
     "export const CHANGE_DATE_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'group.member', 'group.steward', 'profile.assignment', 'plugin.capability'];\n",
     "export const CHANGE_DATE_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'group.member', 'group.steward', 'profile.assignment', 'plugin.capability'];\n",
     {LT_R1, LT_R2}),
    ('section 5.4: the decide form preselects the natural choice over the filed one', LIFETIME,
     "  const preselected = filed && options.includes(filed.choice) ? filed.choice : naturalChoice(targetType);\n",
     "  const preselected = naturalChoice(targetType);\n",
     {LT_R4}),
    ('section 5.4: the decider drops the task bound (a wider lifetime)', LIFETIME,
     "  if (filed.choice === 'until-task' && chosen.choice !== 'until-task') throw widens('dropping the task bound');\n",
     "",
     {LT_R4B}),
    ('section 9.1: the MCP filing drops its lifetime field', REGISTRY,
     "            ...pick(args, ['targetType', 'targetId', 'change', 'granteePrincipalId', 'granteeType', 'reason', 'relatedTaskId', 'relatedPhaseId', 'lifetime']),\n",
     "            ...pick(args, ['targetType', 'targetId', 'change', 'granteePrincipalId', 'granteeType', 'reason', 'relatedTaskId', 'relatedPhaseId']),\n",
     {LT_R7}),
    ("section 2.1: the filing ignores the requester's lifetime", SERVICE,
     "    filing.lifetime = { ...parseChangeLifetime(input.lifetime, ",
     "    filing.lifetime = { ...parseChangeLifetime(undefined, ",
     {LT_R1, LT_R2, LT_R3, LT_R4, LT_R4B, LT_R6, LT_R7}),
    ("Q11 (a): the decide ignores the decider's lifetime", SERVICE,
     "    const chosenLifetime = input.lifetime === undefined || input.lifetime === null ? null : ",
     "    const chosenLifetime = input.lifetime === undefined || input.lifetime === null || Boolean(input) ? null : ",
     {LT_R4C, LT_R5}),
    ('E1085: deliver drops non-approval task.stuck exception webhooks', ENDPOINTS,
     "    if (isApprovalNotice(notice)) return 0;\n    let dispatched = 0;\n",
     "    if (isApprovalNotice(notice) || notice.name === 'task.stuck') return 0;\n    let dispatched = 0;\n",
     {LT_R8}),
    ('section 7.4: a dated role is admitted for a change that is not a widening', LIFETIME,
     "  if (choice !== 'keep' && ROLE_LIFETIME_TARGETS.includes(ctx.targetType) && !roleWidens(ctx.roleBefore, ctx.roleAfter)) {\n",
     "  if (choice !== 'keep' && ROLE_LIFETIME_TARGETS.includes(ctx.targetType) && !roleWidens(ctx.roleBefore, ctx.roleAfter) && ctx.targetType === 'never') {\n",
     {LT_R3}),
]

# Every control with the suite it is measured on.

# Slice S7: (name, file, anchor, replacement, the exact set of tests of GROUP_SUITE that must fail)
_G = {t.split(':')[0]: t for t in (
    'V1: the live CHECK admits exactly the types of CHANGE_TARGET_TYPES, the five Group-plane ones among them: S7 widens nothing',
    'M1: an operator files an add, a root session alone decides it, and the row and its audit carry the decision',
    'M2: a live owner and a live manager file on their own Group; a non-steward, an inert steward and another Group are refused by name',
    'M3: a directory row is refused at filing; a local row on a bound Group is the shown exception and the directory rule stands',
    'M4: what a decider could never approve refuses at filing: an agent, a Connector, a disabled Account, a legacy one, a held row, an absent one',
    'M5: section 5.5 (d): the break-glass root named as the member is refused; a stored root session decides and is stamped',
    'M6: section 6: a membership that moved after filing lapses the request and applies nothing',
    'M7: section 6: a Group bound to a directory after filing lapses the request EDIT_STALE',
    'S1: gate (iii): a live owner files a manager appointment, ANOTHER live owner decides it with the one step-up, through the owner predicate',
    'S2: gate (iii) holds at decide: an appointee who is no active member is refused by name for an owner, the token unspent; a root session appoints it inert',
    'S3: section 5.1 (4): an owner row is filed by an administrator and decided by a root session alone; a Group owner neither files nor decides it',
    'S3b: section 4.1 row 3: a Group owner does not file an owner row',
    'S4: section 5.1 (4): an administrator decides a manager row, as the fallback on every owner-tier target, and its standing is recorded',
    'S5b: section 3: an owner row is never removed through a request',
    'S5c: section 4.1 row 3: a manager does not file a Group role',
    'S5: a manager row is removed through a request, decided by another owner; the named manager and another manager do not decide it',
    'S6: section 5.5 (d): the appointee decides nothing about itself, even when it became an owner after filing',
    'S8: section 6: a Group role that moved after filing lapses the request',
    'S7: an ineligible holder and a held row refuse at filing',
    'S9: section 5.1 (4): root removes a manager row through removeAsRoot (managerOnly) with standing root',
    'L1: an operator files a create, a root session alone decides it: the Group and its principal exist, created by the decider',
    'L2: section 12 Q14 (a): a live Group owner files the rename of its own Group; the principal follows it; a manager and a stranger are refused',
    'L3: a rename filed against a name that changed lapses; a description or a binding is no field of it',
    'L4: a delete inherits the direct refusals at decide, the token unspent; empty, it terminates the principal; a Group owner never files it',
    'L5: section 6: a create whose requested name was taken after filing lapses EDIT_STALE',
    'L6: section 6: a Group deleted after filing lapses the request EDIT_STALE',
    "O1: a live owner files a disable; a root session decides with the decision's one step-up as the evidence; the audit row carries it",
    'E1: the manager appointment refuses evidence no decision consumed',
    'E2: the manager removal refuses evidence no decision consumed',
    'E3: the ownership status act refuses evidence no decision consumed',
    'P1: an operator files an assign to an Account and to a Group; a root session alone decides; the unassign removes the row',
    'P2: the refusals: a member of a Group grantee decides nothing; an unpublished profile, a Connector grantee, an ordinary user, an absent or held row',
    'P3: section 6: a profile republished after filing lapses the request',
    'P4: section 6: an assignment changed after filing lapses the request EDIT_STALE',
    'T1: an added row is never kept: it carries an expiry, narrowed only to a shorter one; a lifecycle act is keep only',
    'T2: section 7.4: the sweep removes the member, the manager and the assignment on their date, audited as the direct act and once',
    'T3: section 7.4: a row someone changed since is left as it is and the revert says why',
    "F1: section 12 Q26 (a): a Group owner's Connector files over MCP and over REST; it never decides; a credential that cannot read the Group sees it as absent",
    "T4: section 7.4 row 1: a member added until-task leaves at the task's terminal; one added until a date stays",
    'F2: the preview answers each target with its deciders, reads the Group and writes nothing',
    "F3: section 6: the decider's view names the edges of a removal",
    'F4: section 7.4: a removal offers keep alone, an addition its date or a task',
)}


def _g(*names):
    return {_G[name] for name in names}


GROUP_TARGETS = 'backend/src/services/GroupChangeTargets.ts'
GROUPS = 'backend/src/services/GroupService.ts'
STEWARDS = 'backend/src/services/GroupStewardService.ts'
PROFILES = 'backend/src/services/AccessProfileService.ts'
GROUP_CONTROLS = [
    ('section 5.5 (d): the member or appointee an approved change names decides it', SERVICE,
     "    if ((targetType === 'group.member' || targetType === 'group.steward') && approved.accountPrincipalId) {\n",
     "    if ((targetType === 'group.member' || targetType === 'group.steward') && approved.accountPrincipalId && false as boolean) {\n",
     _g('M5', 'S5', 'S6')),
    ('section 5.1 (4): an administrator decides an owner row', SERVICE,
     "    const rootOnly = changeTargetNeedsRootSession(targetType) || ownerRow || hardReportDelete;\n",
     "    const rootOnly = changeTargetNeedsRootSession(targetType) || (ownerRow && false as boolean) || hardReportDelete;\n",
     _g('S3')),
    ('section 3: gate (iii) is bypassed: a Group owner appoints through the root act', GROUP_TARGETS,
     "    const steward = input.deciderStanding === 'group-owner'\n",
     "    const steward = input.deciderStanding === 'group-owner' && false as boolean\n",
     _g('S1', 'S2')),
    ('section 3: a manager removal by a Group owner runs the root act', GROUP_TARGETS,
     "      const removed = input.deciderStanding === 'group-owner'\n",
     "      const removed = input.deciderStanding === 'group-owner' && false as boolean\n",
     _g('S5')),
    table_control('section 5.1 (4): an administrator decides group.member', 'group.member',
                  "tier: 'root'", "tier: 'administrator'", _g('M1', 'F2')),
    table_control('section 5.1 (4): an administrator decides group.lifecycle', 'group.lifecycle',
                  "tier: 'root'", "tier: 'administrator'", _g('L1', 'F2')),
    table_control('section 5.1 (4): an administrator decides group.ownership_status', 'group.ownership_status',
                  "tier: 'root'", "tier: 'administrator'", _g('O1', 'F2')),
    table_control('section 5.1 (4): an administrator decides profile.assignment', 'profile.assignment',
                  "tier: 'root'", "tier: 'administrator'", _g('P1', 'F2')),
    ('section 4.1 row 3: an ordinary user files a Group-plane target with no live row', SERVICE,
     "!(await groupStewardService.isLive(pool, act.groupId, ctx.accountId, act.roles))) {\n",
     "(await groupStewardService.isLive(pool, act.groupId, ctx.accountId, act.roles)) === null) {\n",
     _g('M2', 'L2', 'O1', 'F1', 'F2', 'S5c')),
    ('section 12 Q14 (a): a manager files a rename', GROUP_TARGETS,
     "roles: action === 'delete' ? [] : ['owner'] });\n",
     "roles: action === 'delete' ? [] : ['owner', 'manager'] });\n",
     _g('L2')),
    ('section 12 Q14 (a): a Group owner files a delete', GROUP_TARGETS,
     "roles: action === 'delete' ? [] : ['owner'] });\n",
     "roles: ['owner'] });\n",
     _g('L4')),
    ('section 4.1 row 3: a Group owner files an owner row', GROUP_TARGETS,
     "roles: change.role === 'owner' ? [] : ['owner'] });\n",
     "roles: ['owner'] });\n",
     _g('S3b')),
    ('section 4.1 row 3: a manager files a manager row', GROUP_TARGETS,
     "roles: change.role === 'owner' ? [] : ['owner'] });\n",
     "roles: change.role === 'owner' ? [] : ['owner', 'manager'] });\n",
     _g('S5c')),
    ('section 4.2: a Group the credential cannot read is answered as present', GROUP_TARGETS,
     "  if (!row || (readable && !readable(String(row.id)))) throw notFound('Group');\n",
     "  if (!row || (readable && false as boolean && !readable(String(row.id)))) throw notFound('Group');\n",
     _g('F1')),
    ('section 12 Q13 (a): a directory row is removed through a request', GROUP_TARGETS,
     "    if (source !== 'local') {\n",
     "    if (source !== 'local' && false as boolean) {\n",
     _g('M3')),
    ('section 3: an owner row is removed through a request', GROUP_TARGETS,
     "    if (held === 'owner') {\n",
     "    if (held === 'owner' && false as boolean) {\n",
     _g('S5b')),
    ('section 3: a held membership is filed again', GROUP_TARGETS,
     "    if (source !== null) throw refuse(409, 'ALREADY_HELD',",
     "    if (source !== null && false as boolean) throw refuse(409, 'ALREADY_HELD',",
     _g('M3', 'M4')),
    ('section 3: a parented or Group member is filed', GROUP_TARGETS,
     "    if (account.kind === 'agent' || account.kind === 'group' || account.parent_principal_id) {\n",
     "    if (account.kind === 'agent' && false as boolean) {\n",
     _g('M4')),
    ('section 3: an ineligible Group role holder is filed', GROUP_TARGETS,
     "    if (ineligible) {\n",
     "    if (ineligible && false as boolean) {\n",
     _g('S7')),
    ('section 3: an unpublished profile is filed', GROUP_TARGETS,
     "    if (!profile.published_version_id) {\n",
     "    if (!profile.published_version_id && false as boolean) {\n",
     _g('P2')),
    ('section 3: a taken Group name is filed', GROUP_TARGETS,
     "  if (taken) throw refuse(409, 'GROUP_NAME_EXISTS',",
     "  if (taken && false as boolean) throw refuse(409, 'GROUP_NAME_EXISTS',",
     _g('L1')),
    ('section 2.1: a Group-plane target carries a grantee', SERVICE,
     "      || (isGroupPlaneTarget(targetType) && targetType !== 'profile.assignment')\n",
     "",
     _g('M1', 'M4', 'S1')),
    ('section 6: the stale check no longer reads the membership', GROUP_TARGETS,
     """? "the Account's membership changed" : null;\n""",
     """? null : null;\n""",
     _g('M6')),
    ('section 6: the stale check no longer reads a Group role', GROUP_TARGETS,
     """? "the Account's Group role changed" : null;\n""",
     """? null : null;\n""",
     _g('S8')),
    ('section 6: the stale check no longer reads the name', GROUP_TARGETS,
     "? 'its name changed' : null;\n",
     "? null : null;\n",
     _g('L3')),
    ('section 6: the stale check no longer reads the ownership status', GROUP_TARGETS,
     "? 'its ownership status changed' : null;\n",
     "? null : null;\n",
     _g('O1')),
    ('section 6: the stale check no longer reads the published version', GROUP_TARGETS,
     "return 'its published version changed';\n",
     "return null;\n",
     _g('P3')),
    ('section 6: the stale check no longer reads a Group directory binding', GROUP_TARGETS,
     "if (directoryBound(group) !== before.directoryBound) return 'its directory binding changed';\n",
     "if (directoryBound(group) !== before.directoryBound) return null;\n",
     _g('M7')),
    ('section 6: the stale check no longer reads a create name race', GROUP_TARGETS,
     "return taken ? 'a Group with that name now exists' : null;\n",
     "return taken && false as boolean ? 'a Group with that name now exists' : null;\n",
     _g('L5')),
    ('section 6: the stale check no longer detects a deleted Group', GROUP_TARGETS,
     "if (e instanceof ApprovalError) return 'the Group no longer exists';\n",
     "if (e instanceof ApprovalError) return null;\n",
     _g('L6')),
    ('section 6: the stale check no longer reads an existing profile assignment', GROUP_TARGETS,
     """return (assignment ? String(assignment.id) : null) !== (before.assignmentId ?? null) ? "the assignee's assignment changed" : null;\n""",
     """return (assignment ? String(assignment.id) : null) !== (before.assignmentId ?? null) && false as boolean ? "the assignee's assignment changed" : null;\n""",
     _g('P4')),
    ('section 7.1: a root manager removal records the wrong standing', GROUP_TARGETS,
     "standing: input.deciderStanding, managerOnly: true });\n",
     "standing: 'other', managerOnly: true });\n",
     _g('S9')),
    ('section 5.3: the status act takes evidence no decision consumed', GROUPS,
     "within ? await decisionEvidenceToken(client, within.evidence) : await stepUpService.consume(client, {\n",
     "within ? (void decisionEvidenceToken, { tokenId: within.evidence.tokenId }) : await stepUpService.consume(client, {\n",
     _g('E3')),
    ('section 5.3: the manager appointment takes evidence no decision consumed', STEWARDS,
     "within ? await decisionEvidenceToken(client, within.evidence) : await stepUpService.consume(client, {\n",
     "within ? (void decisionEvidenceToken, { tokenId: within.evidence.tokenId }) : await stepUpService.consume(client, {\n",
     _g('E1')),
    ('section 5.3: the manager removal takes evidence no decision consumed', STEWARDS,
     "    if (options.evidence) stepUpTokenId = (await decisionEvidenceToken(client, options.evidence)).tokenId;\n",
     "    if (options.evidence) stepUpTokenId = (false as boolean) ? (await decisionEvidenceToken(client, options.evidence)).tokenId : options.evidence.tokenId;\n",
     _g('E2')),
    ('section 7.1: the membership audit loses the decision ledger', GROUPS,
     "kind: row.kind, source, ...within?.ledger },",
     "kind: row.kind, source },",
     _g('M1')),
    ('section 7.1: the steward audit loses the decision ledger', STEWARDS,
     "          chain: await auditChainFor(client, ownerId),\n          ...within?.ledger,\n",
     "          chain: await auditChainFor(client, ownerId),\n",
     _g('S1')),
    ('section 7.1: the assignment audit loses the decision ledger', PROFILES,
     "metadata: { assigneeType, assigneeId, ...within?.ledger },",
     "metadata: { assigneeType, assigneeId },",
     _g('P1')),
    ('section 7.4: an added Group-plane row is kept with no expiry', LIFETIME,
     "  'group.member', 'group.steward', 'profile.assignment',\n];\n",
     "];\n",
     _g('M1', 'T1', 'T2', 'T3', 'T4', 'F4')),
    ('section 7.4: a removal is dated like an addition', LIFETIME,
     "  if (removesRow) return ['keep'];\n",
     "  if (removesRow && false as boolean) return ['keep'];\n",
     _g('F3', 'F4', 'M3', 'P1', 'S5', 'S8', 'S9')),
    ('section 7.4: the date sweep leaves the Group plane alone', REVERT,
     "export const CHANGE_DATE_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'group.member', 'group.steward', 'profile.assignment', 'plugin.capability'];\n",
     "export const CHANGE_DATE_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'plugin.capability'];\n",
     _g('T2', 'T3')),
    ('section 7.4 row 1: the terminal reaper leaves the Group plane alone', REVERT,
     "export const CHANGE_TASK_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'group.member', 'group.steward', 'profile.assignment', 'plugin.capability'];\n",
     "export const CHANGE_TASK_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'plugin.capability'];\n",
     _g('T4')),
    ('section 7.4: a revert removes a row its decision did not write', GROUP_TARGETS,
     "if (!row || row.source !== 'local' || row.stamp !== effect.addedAt) return",
     "if (!row || row.source !== 'local') return",
     _g('T3')),
    ('section 5.4: a decider widens a Group-plane change', SERVICE,
     "GROUP_ROW_TARGETS.includes(type) ? ['expiresAt'] : [] as string[]",
     "GROUP_ROW_TARGETS.includes(type) ? ['expiresAt', 'accountPrincipalId'] : [] as string[]",
     _g('T1')),
    ('section 6: a membership diff names no edge', SERVICE,
     "      edge(account, `group:${group.id}`, 'member', before.memberSource != null, !removes, 'membership');\n",
     "",
     _g('F3')),
]


# Slice S8 (design sections 3, 4.1, 4.2, 5.1, 5.4, 6, 7.2 and 7.4; card 066b896c).
PLUGIN_SUITE = 'src/__tests__/changeRequestPluginTargetLive.test.ts'
_P = [
    'P1: refused before, filed, decided with one step-up, reaches the upstream at the next request, audited, and the row says who and why',
    'P2: a denial writes nothing and the capability stays refused',
    'U1: file-granted, table empty: the capability holds as it always did',
    'U2a: file-denied, table-granted: a write rule opens',
    'U2b: file-denied, table-granted: a read rule guarded by a capability opens',
    'U2c: the row opens only the capability it names',
    "U3a: another Account's row gives nothing",
    'U3b: a row on another plugin gives nothing',
    'U4a: a row gives what the file would and nothing beyond it: the guarded rule opens, the plugin is not listed and its view rule stays closed',
    'U4b: availability is ANDed after the capability: a disabled plugin stays closed to a table row',
    'U4c: view is never taken from a row: the file or the default gives it (E313)',
    'U5a: a row shows the settings entry behind its capability in the registry',
    'U5b: the registry states that entry writable for the row holder',
    'U5c: the registry describes the row holder as write-capable through the proxy',
    "U6: the plugin backend's effective read honours a table capability, and refuses once the row is gone",
    "U7: a Connector of the Account carries the Account's row, read and write scope still apply",
    'E1: an expired row stops at the next request, before any sweep, and the listed description follows',
    'E2: the date sweep removes the row, stamps the request once and audits the revert',
    'E3a: a fresh request replaces an expired row the sweep has not reached',
    'E3b: the sweep removes only the row its decision wrote: the later row stands and the first request records why',
    'E4: a row removed by any means bites on the next request, with no restart',
    "E5: until-task: a row decided to end with its Task ends at the Task's terminal",
    'E6: a disabled Account loses a table row at once, as it loses a file entry',
    'C1a: a plugin the file does not show the filer answers exactly as an absent one, and names nothing',
    'C1b: a legacy entry has no capability vocabulary: absent, even to an administrator',
    'C1c: a plugin disabled for everyone reads as absent to an ordinary user, and stays filable by an administrator',
    'C2a: a filing names its capability',
    'C2b: view is the E313 default and not requestable',
    'C2c: the capability is validated against the loaded manifest',
    'C2d: a change carries capability and expiresAt only',
    'C2e: the target names a plugin',
    'C2f: a request-made row always expires, within 90 days',
    'C3a: what the file already gives is refused',
    'C3b: what a live row already gives is refused',
    'C4a: an ordinary user asks for itself only; root and an administrator name any Account; a Connector is inert',
    "C4b: a plugin capability is never a Group's",
    'C4c: the Account in a pair target is the grantee: it cannot name another',
    "C5: a repeated filing converges on the filer's own pending request",
    "C6: the preview names the plugin's capabilities to one who may read it, its deciders and its lifetimes, and writes nothing",
    'D1: root or an administrator session decides; an ordinary user and a bearer do not',
    'D2: section 5.5: the grantee does not decide its own capability, and a stranger does not see the request of another',
    'D3: a decider narrows the date only: later, or any other field, is refused; the narrowed date is what the row and the revert carry',
    'D4: section 6: what changed between filing and decide lapses the request and applies nothing',
    'D5: section 6: a capability the plugin no longer declares lapses the request at decide',
    "D6: section 6: the decider's view names the edge the row adds",
    'D7: section 6: a plugin no longer installed lapses the request at decide',
    'D8: a row that lands between the stale check and the insert refuses by name and leaves the row as it was',
    'M1: a Connector files for its own Account on the bearer door; a person decides on the board; the capability opens',
    'M2: a credential without services:read reads no plugin: concealed as an absent one',
    'M3: MCP: the filing runs through relayhall_access_request with the same refusals, and there is no plugin tool (design section 9.1)',
]
PLUGIN_READS = 'backend/src/services/PluginAccessEntries.ts'
PLUGIN_TARGETS = 'backend/src/services/PluginChangeTargets.ts'
PLUGIN_CONTRACT = 'backend/src/services/PluginHostContract.ts'
PLUGIN_PROXY = 'backend/src/middleware/pluginProxy.ts'
PLUGIN_ROUTES = 'backend/src/routes/plugins.ts'
PLUGIN_HOST = 'backend/src/routes/pluginHost.ts'


def _p(*prefixes):
    found = {title for title in _P if any(title.startswith(prefix + ':') for prefix in prefixes)}
    if len(found) != len(prefixes):
        raise SystemExit(f'a plugin control names an absent test: {prefixes}')
    return found


PLUGIN_CONTROLS = [
    ('section 7.4: an expired row still grants', PLUGIN_READS,
     "const LIVE_ENTRY = '(expires_at IS NULL OR expires_at > NOW())';\n",
     "const LIVE_ENTRY = '(TRUE)';\n",
     _p('E1', 'E3a', 'E3b')),
    ('section 3: a row on another plugin counts', PLUGIN_READS,
     "`SELECT capability FROM plugin_access_entries WHERE plugin_name = $1 AND account_id = $2 AND ${LIVE_ENTRY}`, [pluginName, accountId]);\n",
     "`SELECT capability FROM plugin_access_entries WHERE $1::text IS NOT NULL AND account_id = $2 AND ${LIVE_ENTRY}`, [pluginName, accountId]);\n",
     _p('U3b')),
    ('section 3: a row of another Account counts', PLUGIN_READS,
     "`SELECT capability FROM plugin_access_entries WHERE plugin_name = $1 AND account_id = $2 AND ${LIVE_ENTRY}`, [pluginName, accountId]);\n",
     "`SELECT capability FROM plugin_access_entries WHERE plugin_name = $1 AND $2::uuid IS NOT NULL AND ${LIVE_ENTRY}`, [pluginName, accountId]);\n",
     _p('C1c', 'C2f', 'C4a', 'C4c', 'C5', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'E1', 'E2', 'E3a', 'E3b', 'E4', 'E5', 'E6', 'M1', 'M3', 'P2', 'U2c', 'U3a', 'U3b', 'U6')),
    ('E313: view is taken from a row', PLUGIN_CONTRACT,
     "  return capability !== PLUGIN_DEFAULT_CAPABILITY && entries.has(capability);\n",
     "  return entries.has(capability);\n",
     _p('U4c')),
    ('section 3: a row opens every capability', PLUGIN_CONTRACT,
     "  return capability !== PLUGIN_DEFAULT_CAPABILITY && entries.has(capability);\n",
     "  return capability !== PLUGIN_DEFAULT_CAPABILITY && entries.size > 0;\n",
     _p('U2c')),
    ('section 3: the proxy read path ignores the table', PLUGIN_PROXY,
     "          : pluginAccountCan(plugin!.config,account,capability,entries);\n",
     "          : pluginAccountCan(plugin!.config,account,capability);\n",
     _p('U2b')),
    ('section 3: the proxy write path ignores the table', PLUGIN_PROXY,
     "          ? pluginAccountHasExplicitGrant(plugin!.config,account,capability,entries)\n",
     "          ? pluginAccountHasExplicitGrant(plugin!.config,account,capability)\n",
     _p('P1', 'U2a', 'U5b', 'U6', 'U7', 'E1', 'E3a', 'E3b', 'E4', 'E5', 'E6', 'D1', 'U4a', 'M1')),
    ('section 3: the effective read ignores the table', PLUGIN_HOST,
     '    if (!pluginAccountCan(plugin.config, sub, capability, await pluginAccessEntriesFor(plugin.config, sub, capability))) { sendPluginNotFound(res); return; }\n',
     "    if (!pluginAccountCan(plugin.config, sub, capability, await pluginAccessEntriesFor(plugin.config, sub, 'view'))) { sendPluginNotFound(res); return; }\n",
     _p('U6')),
    ('section 3: the registry hides the settings entry a row opens', PLUGIN_ROUTES,
     "      ? (entry.settings ?? []).filter(setting => pluginAccountCan(plugin.config, account, setting.capability, entries))\n",
     "      ? (entry.settings ?? []).filter(setting => pluginAccountCan(plugin.config, account, setting.capability))\n",
     _p('U5a', 'U5b')),
    ('section 3: the registry states a row-opened entry read-only', PLUGIN_ROUTES,
     "baseRoute ? baseRoute.allow : [], setting.path, entries) }))\n",
     "baseRoute ? baseRoute.allow : [], setting.path) }))\n",
     _p('U5b')),
    ('section 3: the registry describes a row holder as not write-capable', PLUGIN_ROUTES,
     "        writeCapable: pluginCanWriteThroughProxy(plugin.config, account, scopes, baseRoute.allow, entries),\n",
     "        writeCapable: pluginCanWriteThroughProxy(plugin.config, account, scopes, baseRoute.allow),\n",
     _p('U5c')),
    ('section 4.2: a plugin the file does not show is read', PLUGIN_TARGETS,
     '  if (!pluginAccountCan(plugin.config, ctx.accountId)) return false;\n',
     '  if (!pluginAccountCan(plugin.config, ctx.accountId) && false as boolean) return false;\n',
     _p('C1a', 'M3')),
    ('section 4.2: a legacy entry is read', PLUGIN_TARGETS,
     '  return plugin?.manifest && isPluginV1(plugin.manifest) ? plugin : null;\n',
     '  return plugin?.manifest && (isPluginV1(plugin.manifest) || true as boolean) ? plugin : null;\n',
     _p('C1b')),
    ('section 4.2: a disabled plugin is read by an ordinary user', PLUGIN_TARGETS,
     "  return (await pluginSettingsService.availability(plugin.name, ctx.accountId)).state !== 'disabled';\n",
     "  return (await pluginSettingsService.availability(plugin.name, ctx.accountId)).state !== 'disabled' || true as boolean;\n",
     _p('C1c')),
    ('section 4.2: a credential without services:read reads a plugin', PLUGIN_TARGETS,
     "  if (!scopesSatisfy(ctx.filerScopes, 'services:read' as never)) return false;\n",
     "  if (!scopesSatisfy(ctx.filerScopes, 'services:read' as never) && false as boolean) return false;\n",
     _p('M2')),
    ('section 3: a filing with no capability is not refused by its name, so the preview stop is lost', PLUGIN_TARGETS,
     "    throw refuse(422, 'CAPABILITY_REQUIRED', 'a plugin.capability change names its capability',",
     "    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a plugin.capability change names its capability',",
     _p('C2a', 'C6')),
    ('E313: view is requestable', PLUGIN_TARGETS,
     "  if (capability === PLUGIN_DEFAULT_CAPABILITY) {\n",
     "  if (capability === PLUGIN_DEFAULT_CAPABILITY && false as boolean) {\n",
     _p('C2b')),
    ('section 3: a capability the manifest does not name is requestable', PLUGIN_TARGETS,
     "  if (!capabilities.includes(capability)) {\n",
     "  if (!capabilities.includes(capability) && false as boolean) {\n",
     _p('C2c')),
    ('section 3: a change carries foreign fields', PLUGIN_TARGETS,
     "  if (unknown.length > 0) {\n",
     "  if (unknown.length > 0 && false as boolean) {\n",
     _p('C2d')),
    ('section 2.1: a target with a malformed Account passes', PLUGIN_TARGETS,
     '(parts.length === 2 && !UUID_PATTERN.test(parts[1]))) {\n',
     '(parts.length === 2 && !UUID_PATTERN.test(parts[1]) && false as boolean)) {\n',
     _p('C2e')),
    ('section 2.1: the Account in a pair target may differ from the grantee', PLUGIN_TARGETS,
     "  if (parts.length === 2 && parts[1].toLowerCase() !== grantee.id.toLowerCase()) {\n",
     "  if (parts.length === 2 && parts[1].toLowerCase() !== grantee.id.toLowerCase() && false as boolean) {\n",
     _p('C4c')),
    ('section 4.2: a capability already held is filed', PLUGIN_TARGETS,
     "  if (await held(q, plugin, grantee.id, capability)) {\n",
     "  if (await held(q, plugin, grantee.id, capability) && false as boolean) {\n",
     _p('C3a', 'C3b')),
    ('section 4.2: a held check reads the file alone', PLUGIN_TARGETS,
     'capability, await pluginAccessEntryCapabilities(plugin.name, accountId, q));\n',
     'capability, (await pluginAccessEntryCapabilities(plugin.name, accountId, q)) && undefined);\n',
     _p('C3b', 'D4')),
    ('section 3: the capability is an Account\'s: a Group grantee passes', SERVICE,
     "      if (targetType === 'plugin.capability') {\n        throw refuse(422, 'GRANTEE_NOT_ADMISSIBLE',",
     "      if (targetType === 'plugin.capability' && false as boolean) {\n        throw refuse(422, 'GRANTEE_NOT_ADMISSIBLE',",
     _p('C4b')),
    ('section 6: a plugin no longer installed still applies', PLUGIN_TARGETS,
     "  if (!plugin) return 'the plugin is no longer installed';\n",
     "  if (!plugin) return null;\n",
     _p('D7')),
    ('section 6: a capability the manifest dropped still applies', PLUGIN_TARGETS,
     "  if (!requestablePluginCapabilities(plugin).includes(String(requested.capability))) return 'the plugin no longer names this capability';\n",
     "",
     _p('D5')),
    ('section 6: a capability held since filing is not noticed', PLUGIN_TARGETS,
     "  return await held(q, plugin, String(requested.accountId), String(requested.capability)) ? 'the Account now holds this capability' : null;\n",
     "  return (await held(q, plugin, String(requested.accountId), String(requested.capability))) && false as boolean ? 'the Account now holds this capability' : null;\n",
     _p('D4')),
    ('section 3: the apply loses its audit row', PLUGIN_TARGETS,
     "    action: 'plugin.access.set', actor: input.actor,",
     "    action: 'plugin.access.other', actor: input.actor,",
     _p('P1')),
    ('section 7.4: a dead row blocks a new decision', PLUGIN_TARGETS,
     "        AND expires_at IS NOT NULL AND expires_at <= NOW() RETURNING id::text AS id`, key);\n",
     "        AND FALSE RETURNING id::text AS id`, key);\n",
     _p('E3a', 'E3b')),
    ('section 3: a raced row is overwritten', PLUGIN_TARGETS,
     "     ON CONFLICT ON CONSTRAINT plugin_access_entries_one_row DO NOTHING RETURNING id::text AS id`,\n",
     "     ON CONFLICT ON CONSTRAINT plugin_access_entries_one_row DO UPDATE SET approval_id = EXCLUDED.approval_id, expires_at = EXCLUDED.expires_at RETURNING id::text AS id`,\n",
     _p('D8')),
    ('section 7.4: the revert removes a row its decision did not write', PLUGIN_TARGETS,
     "  const removed = await client.query('DELETE FROM plugin_access_entries WHERE approval_id = $1 RETURNING id::text AS id', [approvalId]);\n",
     "  const removed = await client.query('DELETE FROM plugin_access_entries WHERE $1::uuid IS NOT NULL AND plugin_name = $2 AND account_id = $3 AND capability = $4 RETURNING id::text AS id', [approvalId, effect.plugin, effect.accountId, effect.capability]);\n",
     _p('E3b')),
    ('section 7.4: the date sweep leaves a plugin row', REVERT,
     "export const CHANGE_DATE_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'group.member', 'group.steward', 'profile.assignment', 'plugin.capability'];\n",
     "export const CHANGE_DATE_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'group.member', 'group.steward', 'profile.assignment'];\n",
     _p('E2', 'E3b')),
    ('section 7.4 row 1: a task terminal leaves a plugin row', REVERT,
     "export const CHANGE_TASK_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'group.member', 'group.steward', 'profile.assignment', 'plugin.capability'];\n",
     "export const CHANGE_TASK_REVERT_TARGETS: readonly string[] = ['grant.rows', 'knowledge.compartment', 'knowledge.shared_writer', 'identity.role', 'group.member', 'group.steward', 'profile.assignment'];\n",
     _p('E5')),
    ('section 7.4: a plugin row is keep', LIFETIME,
     "  // Slice S8 (the row named below).\n  'plugin.capability',\n",
     "",
     _p('C2f', 'C6', 'D3', 'E2', 'E3b', 'E5', 'P1')),
    ('section 5.4: the date does not narrow', SERVICE,
     "      'plugin.capability': changeRemovesRow(targetType, requested) ? [] : ['expiresAt'],\n",
     "      'plugin.capability': [],\n",
     _p('D3')),
    ('section 5.1 (4): a root session alone decides', TARGET_TABLE,
     "      tier: 'administrator',\n"
     "      requiredScopes: ['services:write'],\n"
     "      rule: 'Root, or an administrator signed in to the dashboard, with step-up.',\n",
     "      tier: 'root',\n"
     "      requiredScopes: ['services:write'],\n"
     "      rule: 'Root, or an administrator signed in to the dashboard, with step-up.',\n",
     _p('D1', 'C6', 'D2')),
    ('section 6: the diff names no edge', SERVICE,
     "    edge({ type: 'principal', id: String(spec.accountId ?? grantee?.id ?? '') }, `plugin:${spec.plugin ?? ''}`, String(spec.capability ?? ''),\n      Boolean(before.held), true, 'plugin-access');\n",
     "",
     _p('D6')),
    ('section 4.3: the preview lists no capability', SERVICE,
     "bound: targetType === 'plugin.capability' && !('ok' in answer) ? { capabilities: answer.refusal.capabilities, defaultExpiryDays: 14, maxExpiryDays: 90 } : {},\n",
     "bound: {},\n",
     _p('C6')),
]


SECTIONS = [(SUITE, CONTROLS), (OBJECT_SUITE, OBJECT_CONTROLS), (LIFETIME_SUITE, LIFETIME_CONTROLS), (GROUP_SUITE, GROUP_CONTROLS), (PLUGIN_SUITE, PLUGIN_CONTROLS)]
ALL_CONTROLS = [(suite, *control) for suite, controls in SECTIONS for control in controls]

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


def run_suite(copy, out, label, suite):
    report = out / f'{label}.json'
    command = ['node', 'node_modules/jest/bin/jest.js', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
               '--runTestsByPath', suite, '--json', f'--outputFile={report}']
    with (out / f'{label}.log').open('w') as log:
        code = subprocess.run(command, cwd=copy / 'backend', stdout=log, stderr=subprocess.STDOUT, timeout=900).returncode
    result = json.loads(report.read_text()) if report.exists() else {}
    tests = [a for f in result.get('testResults', []) for a in f.get('assertionResults', [])]
    suite_messages = ' '.join(str(f.get('message', '')) for f in result.get('testResults', []))
    return code, tests, re.sub(r'\x1b\[[0-9;]*m', '', suite_messages)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--discover', action='store_true',
                        help='report what each control reddens and continue (for writing the must-fail sets)')
    parser.add_argument('--suite', help='run only the section whose suite path contains this text (a lane run; CI passes none)')
    parser.add_argument('--only', action='append', help='run only the controls whose name contains this text; repeatable (a lane run; CI passes none)')
    args = parser.parse_args()
    global ALL_CONTROLS, SECTIONS
    if args.suite:
        SECTIONS = [section for section in SECTIONS if args.suite in section[0]]
        ALL_CONTROLS = [control for control in ALL_CONTROLS if args.suite in control[0]]
    if args.only:
        def wanted(name):
            return any(text in name for text in args.only)
        SECTIONS = [(suite, [c for c in controls if wanted(c[0])]) for suite, controls in SECTIONS]
        SECTIONS = [section for section in SECTIONS if section[1]]
        ALL_CONTROLS = [control for control in ALL_CONTROLS if wanted(control[1])]
        if not ALL_CONTROLS:
            raise SystemExit('--only matched no control')

    for _, _, path, anchor, replacement, _ in ALL_CONTROLS:
        once((ROOT / path).read_text(), anchor, replacement)
    sets = [(c[0], frozenset(c[5])) for c in ALL_CONTROLS]
    if len(set(sets)) != len(sets) or any(not s for _, s in sets):
        raise SystemExit('every control must declare a non-empty must-fail set that no other control shares')
    if args.describe:
        print(json.dumps([{'control': c[1], 'suite': c[0], 'file': c[2], 'mustFail': sorted(c[5])} for c in ALL_CONTROLS], indent=2))
        print(f'{len(ALL_CONTROLS)} controls, every anchor found exactly once, every must-fail set distinct')
        return

    require_disposable_database()
    if not args.output_dir:
        raise SystemExit('--output-dir is required')
    out = args.output_dir.resolve()
    if out == ROOT or ROOT in out.parents:
        raise SystemExit('--output-dir must lie outside the repository')
    out.mkdir(parents=True, exist_ok=False)

    before = fingerprints(ROOT)
    copy = Path(tempfile.mkdtemp(prefix='change-request-target-drill-'))
    receipts = []
    try:
        shutil.copytree(ROOT, copy, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*IGNORED, '*.log'))
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)

        baseline = {}
        for number, (suite, controls) in enumerate(SECTIONS, start=1):
            code, tests, _ = run_suite(copy, out, f'baseline-{number}', suite)
            titles = [t['title'] for t in tests]
            if code != 0 or not tests or any(t['status'] != 'passed' for t in tests):
                raise SystemExit(f'baseline is not green: {suite}')
            if len(set(titles)) != len(titles):
                raise SystemExit('two tests share a title, so a declared title would not name one test')
            for _, _, _, _, must_fail in controls:
                if not set(must_fail) <= set(titles):
                    raise SystemExit(f'a declared test is absent from the suite: {sorted(set(must_fail) - set(titles))}')
            baseline[suite] = titles

        for index, (suite, name, path, anchor, replacement, must_fail) in enumerate(ALL_CONTROLS, start=1):
            titles = baseline[suite]
            target = copy / path
            original = target.read_text()
            target.write_text(once(original, anchor, replacement))
            try:
                code, tests, suite_messages = run_suite(copy, out, f'control-{index}', suite)
            finally:
                target.write_text(original)
            failed = {t['title'] for t in tests if t['status'] == 'failed'}
            messages = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(
                m for t in tests if t['status'] == 'failed' for m in t.get('failureMessages', [])))
            semantic = code != 0 and [t['title'] for t in tests] == titles and failed == set(must_fail) \
                and all('expect(' in '\n'.join(t.get('failureMessages', [])) for t in tests if t['status'] == 'failed') \
                and not re.search(r'TS\d{4}|SyntaxError|Test suite failed to run|Exceeded timeout|ECONNREFUSED',
                                  messages + suite_messages)
            receipts.append({'control': name, 'suite': suite, 'file': path, 'mustFail': sorted(must_fail),
                             'failed': sorted(failed), 'red': semantic})
            (out / 'receipts.json').write_text(json.dumps(receipts, indent=2))
            print(f"{'RED ' if semantic else 'MISS'} {name} -> {sorted(failed)}", flush=True)
            if not semantic and not args.discover:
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
