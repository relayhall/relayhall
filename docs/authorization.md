## Account owner control (7 October 2026 amendment)

Account ownership is distinct from Task assignment and Report authorship. Newly
created ordinary Projects bind their verified human account as Project owner;
Tasks and Reports store account_owner_principal_id from the authenticated
creation transaction. A Task without that explicit coordinate inherits its
Project owner. No historical records are automatically assigned by migration.

The human owner uses My connections to explicitly appoint a direct Service
connector as Main. The server stores the owning account ID, not a display-name
match. Disabled accounts, revoked credentials, reparented connectors, task-bound
agents and connectors without this appointment cannot use owner-control
lifecycle actions. When Main derivation is active, an appointed Main derives its
owning Account's delegable role scopes (except `root` and `holds:write`) and
task lifecycle role (when `tasks:admin` is in force), minus per-credential
`narrowed_scopes` and intersected with the Connector's `own()` expression.
Non-Main Connectors (both registry Connectors and `oauth:%` OAuth clients) may hold
per-Project or per-object `own_expression.objects` caps edited in **My connections**
or via `connector.object_cap` change requests; OAuth clients start fail-closed at
`objects: []` on first consent and preserve any configured `objects` cap across
re-consent, while appointing a capped Connector as Main atomically restores
`own_expression.objects = 'parent'`. At
appointment, by any door (the owner-control route, an approved
`identity.main_appointment` change or the OAuth Main transition), `mcp`
credentials derive in full while `any` and `api` credentials, including one in
rotation grace, are seeded to their scopes recorded at issue; a credential whose
narrowing was decided carries a seeded stamp, and the pre-switch seed script
never changes it again. New credentials hold what they requested (an issue whose
narrowing cannot be worked out is refused), and the stored scope list is kept as the record at issue and fallback
if Main appointment is removed. While Main derivation is not active, an edit of
an appointed Main's credential is measured against what it holds (its stored
scopes minus `narrowed_scopes`): scopes it adds are written to the stored list,
scopes it drops are narrowed, and a request that does both is one widening. A
role promotion never widens any live credential of an appointed Main, seeded or
not (live keys, keys in rotation grace, OAuth tokens, mcp-pinned keys): the
scopes the new role adds are narrowed on it, and on a live OAuth Main transition
receipt that new tokens copy, and widening it needs an explicit authority edit.
A demotion and a later re-promotion give none of those scopes back. A key whose
only narrowing came from a promotion still counts as never seeded for the
pre-switch seed script. A key holding `holds:write` never derives; an edit that
takes an appointed Main's key off `holds:write` narrows the rest of the role on
it, so it holds the scopes the edit requested whether derivation is on or off.

Owners and appointed Main connectors may explicitly dispose of their owned
subtasks and complete their Tasks. Every subtask must still be completed or
skipped before parent completion. No child is silently accepted. Administrative
disposition is recorded as task.account_disposition with
independentVerification=false; it neither assigns a Verifier nor invents a
review verdict. The independent Verifier path remains separate.

Human writers may administer an exact resource they own without receiving a
global administrator role. This applies only to Task, Project, Phase and Report
resource checks; identity management and other accounts remain outside it.

Existing ownership gaps require a supported, audited reconciliation of exact
records and an explicit owning account. An old read/write grant or a connector's
current ancestor is not sufficient proof to silently transfer historical data.

# Authorization

Every protected RelayHall API route passes through one shared authorization predicate after authentication. Route-family scopes are ceilings; object authority is then evaluated consistently for point reads, mutations, and lists.

## Account roles

Choose the least powerful role that fits the Account's work. A role limits the
actions an identity can perform; it does not automatically give every Account
access to every object. Ownership, grants, visibility, Task assignments,
credential scopes and delegation restrictions also apply.

Every role's purpose, scope ceiling (what it may reach and what it never
reaches), the identity kinds it is meant for and who may assign it are listed
in [roles.md](roles.md). That page is generated from the role catalogue the
board serves at `GET /principals/roles`, and the dashboard shows the same text
under every role selector, so there is one description per role and no second
list to fall out of step.

The editor, user, `reviewer`, qa and agent roles share the same general working ceiling.
Their names describe intended use; they are not five ascending privilege levels.
The `reviewer` and qa roles retain a compatibility exception for verifying older Tasks
without an assigned Verifier. Once a Verifier is assigned, that identity is
required; the Assignee cannot also be the Verifier. Workflow checks still apply.

An Account role is separate from both its identity kind and its role on an
individual Task. Selecting agent here does not create a delegated Agent or
assign a Task. Assignee, Shepherd and Verifier are Task assignments, described
below.

### Changing a role

In **Administration → Identities → Roles**, select an Account and a new role. The selector
offers only roles your login session may assign. Admin can assign all nine;
operator and orchestrator can assign all except admin and orchestrator.
The server requires an administrator login session and audits the change.
You cannot change your own role through this control, or change the reserved
system and dashboard_user identities.

Current login sessions follow the Account's stored role on the next request,
so an Account does not need to sign in again after a role change. Credential
scopes remain a separate restriction. The first-run administrator has the
admin role; the deployment break-glass identity dashboard_user carries
orchestrator and is separate from that named administrator.

## Group principals

Since AZ-A12 a Group is also a principal of kind `group` (same id). It is not an
Account, a Connector or an Agent, and it never acts: a token that resolves to
one is `401`, it holds no credential or login session, it is never a Task role
holder or Report author, never a member of a Group and never a
`granteeType: 'principal'` grantee — a Group's grants stay `granteeType:
'group'`. A Group's grants work exactly as before, whether its principal is
enabled or disabled. What owning an object gives a Group's members is the
Group ownership rule below.

## Group roles (LENSES-c c1-A)

An Account can hold one Group role per Group, `owner` or `manager`
(`group_stewards`, migration 152). Role rows are written and removed by a **root
login session** (`POST` and `DELETE /groups/{id}/stewards`) or, for **manager**
rows only, by a live **owner** of that Group through gate (iii) below: the owner
appoints a manager from the Group's members (`POST /groups/{id}/managers`) and
removes a manager row (`DELETE /groups/{id}/managers/{principalId}`), each on a login session with a step-up bound to the act and the Group
(AZ-A8 clause 8 as ratified, edits 2 and 3). Those are
declared, act-scoped exceptions to §5.2 rule 4, which otherwise keeps
Group-role appointment and removal root-only; they act only in the owner's own
Group and never touch an owner row, which root alone appoints and removes. No administrator,
operator or bearer reaches either act: the root routes test the login session
in the handler, and an elevated Account cannot hold a role.

**Inert rows.** A role row is live only while its holder is active, a member of
the Group by any source, and not `admin`, `operator` or `orchestrator`. All
three are read at use through one shared SQL fragment
(`utils/liveStewardCondition.ts`); an inert row confers nothing. Promotion to
an elevated role therefore makes a row inert at once, and termination leaves
the row in place, inert, rather than removing it (a removal inside termination
would be a Group-role removal reachable by a bearer).

**The edit tier.** A live owner or manager row is what the Group ownership rule
below reads for the edit tier, through the same shared fragment. Beside that, a
role row gives the catalog's steward rows, the team-grants read
(`GET /groups/{id}/grants`), the manager lens and the steward grant act below.

**Steward grants (LENSES-c c2; AUTHZ amendment AZ-A8).** A live
**owner or manager** may share an object it holds with **its own Group**, and
revoke what any steward of the Group shared there:

| act | route | step-up |
| --- | --- | --- |
| share one project, skill or service it holds, `read`/`write`/`use`/`invoke`, with this Group | `POST /groups/{id}/grants` | `group.steward_grant`, Group id |
| revoke a grant of origin `steward` on this Group | `DELETE /groups/{id}/grants/{grantId}` | `group.steward_revoke`, Group id |

The grantee is always the Group in the path, never a principal or another
Group. A share is refused unless the steward holds that verb on that object
through a live grant or a published Access-profile rule, read at the write by
the same conditions the request path uses and the request path's own point
decision admits the steward to that verb on that object now, its role ceiling
included (the content cap: a source the steward cannot exercise confers
nothing), and it may not
outlive the latest of those sources (the covering horizon). A **project** shared
as `read` or `write` reaches the project's Tasks through the exact-project grant
arm, which reads exact grant rows only, so such a share must stand on a live
grant naming that project (the steward's own, or a Group's it belongs to) whose
verb covers the share, and its horizon is taken from those exact grants alone;
an Access-profile rule or a type-wide grant backs no such share (refused
`STEWARD_GRANT_CONTENT_CAP`; the `steward.refuse` audit row names the condition
`content_cap_exact`). The exact grant and the membership carrying it are held
`FOR SHARE` from that check until the share commits, and the held rows are then
looked up again through the same grant condition the cap uses (task-bounded role
grants excluded), so a revoke, an in-place edit or a handover to a task-bounded
role at the same moment waits for the share or refuses it. The object must
exist and be readable by the steward; an absent object and a hidden one answer
the same `404`. `admin`, the typed wildcard and every other resource type are
refused, and a manager stays inside the write set. A manual or creation-default
grant on the Group is never a steward's to revoke. Both acts are a **login
session** of a human Account acting as itself, plus a live role row (read with
row locks inside the act), plus one step-up consumed after every other check.
No bearer, Connector, Agent or MCP call reaches them, and no administrator or
operator either, since an elevated Account holds no live row; `/grants` keeps
`root` on every method. A shared row is not withdrawn when its writer later
loses the source it shared (only its expiry ends it); the writer's next share is
refused.

**The owner-only gates (LENSES-c c1-B).** A live
**owner** row confers exactly four named acts beyond the shared tier, and a
manager row none of them. Each is a **login session** of a human Account acting
as itself, plus a **live owner row** on the Group concerned (read with row
locks inside the act), plus a **single-use step-up** bound to the act and the
object, and none of them goes through the `admin` verb:

| act | route | step-up |
| --- | --- | --- |
| (iii) appoint a **manager** (an active member) in that Group; remove a manager row | `POST /groups/{id}/managers`; `DELETE /groups/{id}/managers/{principalId}` | `group.manager_appoint` / `group.manager_remove`, Group id |
| (i) approve the Charter of a Project the active Group owns, only after the administrator check refused | `POST /projects/{id}/charter/approve` | `charter.approve`, Project id |
| (ii) move an object the Group owns to an active member | `PUT /projects/{id}/owner/steward`, `PUT /tasks/{id}/account-owner/steward` | `ownership.transfer`, object id |
| (DD-5) move one's own object into a Group one owns | the same two routes | `ownership.transfer`, object id |

They are declared, act-scoped exceptions to §5.2 rule 4 (Group-role
appointment and ownership transfer otherwise stay root and administrator acts).
No owner appoints or removes an **owner**; no gate reaches a Skill, a Report or
a Service; no bearer, Connector, appointed Main or MCP call passes; and no
administrator or operator does either, since an elevated Account holds no live
row (promotion to `operator`, `admin` or `orchestrator` makes a row inert on the
next request). Every refusal is named and audited before the token is spent,
the gates' own input and precondition checks included; a refusal that a
concurrent write causes after the checks (two appointments of one Account) is
the same named refusal, and its rollback returns the token.

## Group ownership (AZ-A12 build 2)

A Project's owner, a Task's or a Report's account owner may name a Group. The
owner rule then reads the Group by **tier**, on the acting Account:

| tier | who | actions |
| --- | --- | --- |
| use | an active member of the Group, by any source | `read`, `use`, `invoke` |
| edit | a member holding a **live** `owner` or `manager` row | `read`, `write`, `claim`, `finish`, `release`, `use`, `invoke` |

- **Never `admin`, `shepherd` or `verify`.** No tier admits them; Task roles
  stay on their named holders. This is narrower than a person owner, whose
  owner rule admits any action. The `owner` role confers exactly the manager's
  tier.
- **The role ceiling decides first.** A `viewer` member, or a `viewer` holding a
  manager row, only reads.
- **Liveness is read at use.** The Group principal must be `active` (disabling
  it through `PUT /groups/{id}/ownership-status` suspends every tier on the next
  request and leaves its grants working), the member must be `active` and still
  a member, and a role row must be live (see Inert rows).
- **A Group-owned Project reaches its Phases and Tasks.** A Phase reads its
  Project's owner. A Task with no explicit account owner reads its Project's
  owner (path a), so moving such a Project into a Group moves those Tasks with
  it. A Task whose explicit account owner is someone else is still reached by
  the Project's owning Group (path b): members read it, live owners and
  managers get the ordinary Task write subset (`read`, `write`, `claim`,
  `finish`, `release`), never `use`, `invoke`, `admin`, Shepherd or Verifier.
  Path b needs the Project to exist and be `active`. A person Project owner
  gains no path b: a Task someone else owns stays theirs.
- **Restriction.** A restricted Phase, a restricted Task and a Task under a
  restricted Phase are hidden from plain members (the use tier is suppressed);
  the Group's live owners and managers keep the edit tier on them. Restriction
  suppresses path b for every tier.
- **Account side only.** The rule is evaluated for the Account itself. A
  Connector or Agent under a member Account reaches a Group-owned object only
  through its Account, inside every own() limit of its chain, and an Agent's
  writes stay on its bound Task. Because the Agent-mint ceiling asks the same
  rule, a manager's Connector may request an Agent over rows inside the
  Group-owned Project and is refused rows outside it.
- **Charter approval** of a Group-owned Project asks for `admin`, which no tier
  gives: an administrator approves it as before, and a live **owner** of the
  owning Group approves it through gate (i) with a step-up (see "The owner-only
  gates"); a manager does not. A person owner still approves their own
  Project's Charter.

Point checks, SQL list scopes, the authority preview and the mint ceiling all
read one shared SQL fragment (`utils/groupOwnerCondition.ts`), so a list and a
point decision cannot disagree.

**Skills (AZ-A12 build 4, M-c).** A Skill's owner,
`skills.owner_principal_id` (migration 162), may name a person Account or a
Group. A person owner holds the owner rule on that Skill like a Project's
person owner; a Group owner's members get the use tier (`read`, `use`) and its
live owners and managers the edit tier (`write`: draft Versions, submit for
review, return to draft). Neither reaches publication, retirement, audience or
deletion past their own ceilings: those routes stay `skills:admin`, and
publication stays human-only and independent of the Version's creator. An
unowned Skill (`NULL`) confers nothing. The registry's draft visibility (who
sees unpublished Versions) reads the same owner value and the same fragment;
see "Skill ownership" in [api.md](api.md). Assigning the owner is
`PUT /skills/{id}/owner` (`skills:admin`, point action `admin`), and a move
into, out of or between Groups is the transfer act below.

## Transferring ownership to, from or between Groups (AZ-A12 build 3)

Moving a Project's owner, a Task's account owner or a Skill's owner **into, out
of or between Groups** is its own act. It covers `PUT /skills/{id}/owner`
(audited `skill.owner.change`), `PUT /projects/{id}/owner` (clearing a
Group-owned Project included), `PUT /tasks/{id}/account-owner` (the Task's
effective owner counts, so a Task that takes its Group owner from its Project is
a Group source) and the create form's Group owner selector. Inside the act's
transaction, after its row lock and before its usual owner checks, the server
tests the caller, in this order:

1. **A login session** (a board session or the dashboard JWT). A bearer
   credential is refused `GROUP_OWNER_SESSION_ONLY`: that includes an appointed
   Main Connector holding `projects:admin`, every other `rh_` credential and the
   MCP tool `relayhall_task_account_owner_change`.
2. **Root, or an administrator.** Root is a session holding the `root` scope (an
   `admin` or `orchestrator` Account, or the break-glass dashboard JWT). An
   administrator is an `operator` session, admitted by the same check the role
   and approval acts use. Anyone else is refused
   `GROUP_OWNER_REQUIRES_ADMINISTRATOR`. (Over HTTP the routes' `projects:admin`
   and `tasks:admin` ceilings already stop every other role; creation, whose
   ceiling is `projects:write`, reaches this refusal.)
3. **A single-use step-up** bound to `(ownership.transfer, object id)`, sent as
   `stepUpToken`; else `STEP_UP_REQUIRED` with the `stepUp` challenge naming
   that binding.

Steps 1 and 2 refuse before the token is spent, and any later refusal rolls the
spending back with the rest of the transaction, so a refused caller's token
stays live. Every refusal is audited as a `denied` row of the act's own action
(`project.owner.change`, `task.account_owner.change`) written outside the
rolled-back transaction, naming the refusal and the owner kinds.

Once admitted, the act's usual checks run unchanged, except that the appointed
Main never decides a transfer involving a Group. The break-glass dashboard JWT
therefore moves a Project but not a Task: the Task act admits a stored login
session only. A Group target must be an **enabled** Group principal; a disabled
one is refused `INVALID_OWNER` (Project) or `INVALID_ACCOUNT_OWNER` (Task).
Grants are untouched. The success audit row gains `oldOwnerKind`,
`newOwnerKind`, `groupMemberCountAtTransfer` (the active members of the Group
gaining ownership, else of the Group losing it), `stepUpTokenId`,
`stepUpMethod`, `deciderStanding` (`root` or `administrator`) and the acting
`chain`.

**Undo.** An administrator can undo their own move: back to the person, or a
Project's clear. A Task act always names a target, so undoing a Task's move into
a Group writes the person as the Task's **explicit** account owner, and the Task
no longer follows its Project's owner afterwards.

**Owner selector.** `GET /projects/{id}/owner-candidates` adds `groups[]`, the
enabled Groups with featured Groups first, for a root or administrator login
session; everyone else gets an empty list. The Project's **Access** tab offers
them under *Groups* and asks for the step-up before it sends the transfer. The
create form offers the same choice to the same sessions: the Project is created
and moved to the Group in **one** transaction, with a step-up bound to the id
the form allocates for the new Project. Creation without a Group is unchanged.

Transfers between persons are unchanged: no step-up, the same deciders, the
appointed Main included. The act is session-only; no MCP tool performs it.

#### §5.2 rule 4 and Group transfers

Authority mutation is a closed list of acts (role change, enable, disable and
terminate, grant, profile, warrant and Group mutation, credential issuance and
reveal) that only a root login session performs. Since AZ-A12 the list also
names **transfer of ownership to, from or between Groups**, **Group-role
appointment and removal** and **Group-principal enable and disable**. The last
two stay root login-session acts, beside the owner's gate (iii) for manager
rows. The transfer is the one act-scoped administrator exception: an
**administrator** login session with step-up performs it beside root, as
described above. No other act on the list gains an administrator path. The
grant act gains one act-scoped steward exception (AZ-A8): a live owner or
manager shares with its own Group, and revokes steward-written rows there, as
described under Group roles; no other grant path changes.

## The Access Explorer (AZ-A12 build 6)

The Access Explorer answers "who can do what on this object, and why" from the
**same predicate** the server enforces with. It is a read model: nothing in it
is a second rule set, a cache or a permission. Its first hop is uniform: an
object, its owner (a person or a Group) and the holders of authority on it;
then a Group's members with their tier, an Account's Connectors, and a
Connector's own() cap, grants, Access profiles and warrants
([api.md](api.md), "The Access Explorer").

**What it shows to whom** (design section 5.3, as AZ-A12 amends it):

- Ownership, Groups, membership and Group roles are directory data: any caller
  holding `principals:read` reads them.
- The object hop answers only a caller that can **read** the object; any other
  caller gets the `404` an absent object gets.
- Another principal's authority (its verdict on an object, its grants,
  profiles, own() cap and warrants) is the what-if disclosure and stays with a
  `root` caller. Anyone else sees its own, and a login session also its
  descendants' (the self-service subtree the credential and warrant reads use).
- A Group's live owners and managers, on a login session, see what reaches one
  member **through** their Group (SR-3), and nothing else of that member. A
  steward of a disabled Group holds no tier, and sees nothing here.
- Nothing in any hop goes beyond what the caller's own read surfaces show. A
  principal whose authority the caller may not see is shown as `GET
  /principals` shows it (that record, that list's filter for hidden
  principals). A bound Task is named only to a reader of that Task; warrant
  data only where the warrant registry would show it (a login session over the
  holder's subtree, or root); a child's verdict only where its own authority
  may be seen; an owned object only to a reader of it; a Task's Project owner
  only to a reader of the Project.
- A grant row names an object. A caller that is not root sees its own grant
  rows (the principal hop) and a steward the Group's (SR-3) only where its own
  read of the named object succeeds; a root caller and a root login session
  see the stored rows.
- In the object access summary (`GET /object-access/{type}/{id}`), a Task's
  Phase id and the Phase's confidential flag are shown only to a caller that
  may read that Phase.
- Who counts as root differs by surface, deliberately. The Explorer hops treat
  any caller holding `root` as root, the standard of the what-if preview
  (`GET /access-profiles/what-if`), which a legacy root bearer also reaches;
  only SR-3 and the Access map ask for a root **login session**. No new bearer
  credential carries `root`.
- `GET /principals/me/connectors` returns the caller's own stored
  `own_expression` capability selector IDs directly because it is the Account's
  own configuration on its self-service management surface (written by its own
  subtree and anchored structurally on `parent_principal_id = <caller>`), whereas
  the authority preview and Access Explorer hops narrow Connector selector IDs
  for non-root viewers to objects the viewer may read.

**What a verdict means.** It is the object predicate now: scope ceilings,
transport pins, task state, step-up and handler conditions still gate each
real act, as in the authority preview. Board-wide authority (root, the
administrator roles and authenticated-read visibility) is stated as a class
rather than listed per principal. A listed principal with no actions holds
nothing at the moment (an expired grant, a disabled Account, an inert role
row, a dead chain).

## Lenses (RH-LENSES-d)

A lens decides which dashboard sections a person is **offered**, and nothing
else. `GET /principals/me/lenses` ([api.md](api.md), "Lenses") answers
`member` for every authenticated caller and `admin` for a request that would
pass a `root` ceiling on a **login session**; it reads the same session
classification every login-session act reads, so a bearer credential holding
`root` is never an administrator here, and the break-glass dashboard token is.
It answers `manager`, with the Groups concerned, for a caller holding a **live**
Group role row (LENSES-c c1-B), read through the same shared fragment as the
edit tier; an inert row gives no arm.

Lenses are not an authorization input. No route reads a lens, nothing stores
one, and a token never carries one: every page a lens leads to is decided by
the same scope, role, object and Access-surface checks as before, so a lens is
necessary to be shown a section and never sufficient to use it. A person who
opens an administration page without the admin lens sees what that page's
routes answer them, which for the root-only reads is nothing.

## Evaluation order

Authorization is evaluated in this order:

1. authentication and credential scope ceiling;
2. Principal role ceiling;
3. administrator or object-owner authority (a Group owner by tier, see Group ownership);
4. Task roles: Assignee (`claimant`), Shepherd, and Verifier;
5. initiator read access from server-written provenance;
6. exact and typed-wildcard grants, excluding expired grants;
7. authenticated-read visibility (`shared`, `public`, and Report `default`).

A deny on a point read is concealed as not found. A denied mutation returns a stable forbidden error. If the server cannot evaluate object authority, it fails closed instead of allowing the request or returning exception detail.

### Explicit Project ownership

Project creation records the creator (or, for a parented, nonlegacy Connector
or Agent, its owning human Account) as the Project's owner, beside that owning
Account's separately recorded, revocable Grants (owner ruling E744); the create
form can make a Group the owner instead (see the section above). A human
Project administrator can assign, transfer or clear ownership in the Project's
**Access** tab. The server requires a current human login session (cookie or
dashboard JWT), current `projects:admin` scope and Project administration,
and the last observed Project revision (`If-Match`). An `rh_` bearer credential,
an ordinary Account holding an admin Grant, and an archived Project cannot use
this act. The selected owner must be an active, parentless human Account whose
current role can read and write Projects, or an enabled Group under the Group
transfer rules above; the selected Account need not already hold an admin
Grant. The Access tab explains a role or scope ceiling rather
than presenting an ineffective Grant as owner-management authority.

Ownership supplies existing bounded Project and Phase object authority to the
Account and eligible descendants through the normal predicate. It never lifts
a role or credential scope ceiling. It does not supply Task Assignee,
Shepherd, Verifier or Project-derived Task authority. Transferring or clearing
ownership removes only the old owner arm; independent Grants and Task roles
remain until changed through their own controls. The owner and Project
revision change in one transaction with audit and content-free Project/Phase
access-change feed records. A targeted dashboard hint asks the old/new owner
to reload — and, where either owner is a Group, the Group's active members
(AZ-A12 clause 13); every subsequent API request checks current authority even if a
socket hint is missed. Existing delegated children may need focus/reconnect
or another authoritative refresh after a transfer. The feed never tries to
reconstruct which children had historical access. A content-free
access-change or deletion event whose recorded owner is a Group reaches that
Group's active members through the same membership fragment the owner rule
reads (the use tier); a disabled Group reaches nobody.

The Project record and the Task account-owner read carry `ownerKind` (`human`
or `group`) and `ownerDisplayName` beside the owner id, joined on the server
(clause 12), so a client names a Group owner without listing Group principals
in the person directory.

`root` is the global scope sentinel. Every identity path carries an explicit scope set: principal credentials retain their minted scopes, the legacy service key receives working-plane service scopes without admin/root, and JWT/session identities receive scopes from the trusted role source. Orchestrator/admin identities receive root; operators receive live object-family scopes without root; working roles receive live read/write/use/invoke scopes without admin; viewers receive read scopes only. Missing scopes and unknown session roles fail closed.

The dashboard JWT remains an identity token rather than a capability token: it does not accept a caller-supplied scope claim. After signature and Principal resolution, the server derives its explicit scopes from the Principal role. Current login sessions leave `role_snapshot` null and follow the stored Principal role. The resolver also supports a non-null server-written snapshot as a role ceiling, but current login paths do not mint one.

## Task roles

Task-role identifiers are server-written:

- `ownerPrincipalId` is the `claimant` identifier, labelled **Assignee** in the UI. The Assignee can read, work, finish, and release the Task.
- `shepherdPrincipalId` is the **Shepherd**. The Shepherd can read, release, and use the dedicated role-assignment surface. Every Task names one.
- `verifierPrincipalId` is the **Verifier**. The Verifier can judge completion but cannot do the Assignee's work.

Ordinary authenticated Task creation records revocable, exact read/write Grants
for the actual creator in the creating transaction when that creator is an
Account. When the creator is a parented, nonlegacy Connector or Agent whose
authenticated delegation chain terminates at an active parentless human
Account, the creating transaction grants only that authenticated **human
sponsor** exact read/write access to the new Task — never writing creator
grants onto the Connector or Agent itself (owner ruling E744; Report and
Project creation follow the same rule). The server revalidates the
authenticated chain under principal locks and the current credential's scope
and expiry after waiting. Caller-supplied sponsor identities are never
accepted.

This deliberately replaces the former creator-only creation policy. The
acting Connector or Agent remains the actual creator and Shepherd: sponsorship
appoints no
Assignee or Verifier and grants no admin authority. Scope, role, explicit object
caps and ordinary lifecycle rules still apply. Exact Task grants do not grant
Project access or reveal unrelated restricted Tasks. Only the owning human
Account receives the grants, never the creating or intermediate Connectors. Task-bound Agents still cannot work outside their bound Task.
Service Account parents, system creation and Blueprint creation infer no
human sponsor.

The indefinite append-only `task.sponsor_access` audit records the original
creator, human sponsor, authenticated chain, credential reference and exact
grant IDs. It is provenance, not an authorization fallback. Ordinary grants
remain the only new authority: revocation is honored; reads and idempotent
creation retries never restore it. WRITE implies READ under the existing grant
contract, so revoke both grants to remove sponsor-derived reading and writing.
Connector retirement does not erase the human entitlement, and reparenting
does not transfer old Tasks. No current-parent lookup grants access on reads.

Existing Tasks are never automatically backfilled. A separately reviewed
present-day repair may use the existing owner-plane grants API for exact
Task/human/verb tuples after establishing historical sponsorship and inspecting
prior revocations. The repair evidence binds immutable grant audit events and
returned grant IDs; it must not manufacture creation-time sponsor provenance.
Task details expose caller-scoped lifecycle decisions; mutations recheck authority.

The database and claim operation both refuse an Assignee who is also the Verifier. Tasks created before assignable Verifiers have a bounded compatibility window: a legacy Verifier-capable identity may judge them only while `verifierPrincipalId` is null. Once a Verifier is assigned, exact Principal identity is required.

Generic Task update rejects every Task-role Principal-id field, and generic Task creation rejects every one except `verifierPrincipalId`, which it admits only as a Project or Phase default (see [Default Verifier](#default-verifier) below). A Shepherd or administrator uses:

```http
PATCH /tasks/{task-id}/roles
Content-Type: application/json

{
  "shepherdPrincipalId": "...",
  "verifierPrincipalId": "..."
}
```

The Verifier may be cleared with `null`; the Shepherd may not be cleared. Every assigned identity must be an active Principal. Assigning a Service Principal as Shepherd additionally requires `services:invoke` or `root` for scoped credentials.

**The Verifier role profile follows a person's Verifier change** (owner rulings E1254 and E1255). A Verifier role profile that names a Connector must name the Task's Verifier. When the Verifier changes, is cleared, or `verificationNone` is set while the profile names another Connector, the act of a person goes through and the profile follows in the same transaction, under the Task row lock: it names the new Verifier's Connector (its current descriptor version, default options, no unit), or, when the new Verifier is not a Connector, its Connector, unit, options and parameters are cleared. Model and effort are kept unchanged. The answer carries `warnings[]` `VERIFIER_PROFILE_FOLLOWED` with what changed. A person here is any caller that is not an Agent: a login session, an Account credential, and a Connector acting with no Agent (the classification the role-profile edit guard uses). An Agent, a Shepherd's Agent included, is refused `422 VERIFIER_PROFILE_CONNECTOR_MISMATCH` as before, and the message says that a person can make the change. A shepherd-bound Agent never reaches this route at all (its run cap answers `SHEPHERD_RUN_ACT_REFUSED`). A direct profile write that names a Connector other than the Verifier is still refused. Change requests and bulk apply keep the refusal. On the default Verifier routes (a login session), a Project's or Phase's own default Verifier profile follows the scope's effective default Verifier the same way.

### Verification modes and the chain guard

Universal harness connector design, section 6.8 (choice C10 = B). Each Task shows a **verification mode**:

- `human`: the Verifier is a person. Derived from the Verifier, never stored.
- `service`: the Verifier is a `service` principal or an appointed Agent.
  Derived, never stored.
- `none`: no verification. Stored as `tasks.verification_none` (migration 170),
  which a CHECK keeps apart from a Verifier. `unassigned` is a Task with
  neither.

**Who may set `none`.** Only the Task's Shepherd or an administrator-class actor
(the roles act's own `shepherd` predicate), or the Account-control path for the
Task. Never an Agent, and never a principal of the guarded set G(Task) below,
on any basis: G is checked before the Account-control path, so a Main
connector that executes or implements the Task is refused
`VERIFICATION_NONE_CHAIN_GUARDED` even though it holds that path. A human
Account is never in G and keeps the Account-control path.
It is set at creation (`POST /tasks` with `"verificationNone": true`, which
displaces and audits an inherited Phase or Project default; refused beside
`verifierPrincipalId`), in the status the create lands the Task in, To Do or
Ideas (an explicit `ideas`, or the inbox-phase default when no status is
given), or on `PATCH /tasks/{id}/roles` with
`{"verificationNone": true}` on its own, while the Task is To Do and has never
started: `started_at` is unset and there is no `task.claimed` or
`handover.finish` entry and no execution lease. A current Verifier is cleared
in the same transaction and audited as displaced. A Project or Phase default
never sets it. A Blueprint Task may carry `"verification": "none"`; it takes
effect only when the instantiating caller is one of these actors.

**Clearing.** Assigning a Verifier clears `none` in the same UPDATE;
`{"verificationNone": false}` clears it too. Once cleared, it can never be set
again on that Task. Every set and clear writes one audit row
(`task.verification_none.set` / `.clear`: who, when, the basis and any
displaced default) and a `task.verification_mode` system entry in the Timeline.

**Finish.** `POST /tasks/{id}/finish` on a `none` Task completes it in the same
transaction, with the terminal effects of any move to `completed`: Subtasks in
Review are completed with the reason `verification: none`, the access vehicle
is detached, access requests are reaped, the lifecycle policy is asked and the
dependents receive `task.ready` (and the Connector `implement` ring). The
setter is re-checked first: when the stored setter shares a chain with the
finishing actor, the claimer or the execution connector and did not act on
the Account-control path, finish refuses `VERIFICATION_NONE_SELF_SET`. A move
to `review` on a `none` Task is refused `VERIFICATION_NONE_NO_REVIEW`, the
assigned-connector claim admits a `none` Task without a Verifier, and the
legacy unassigned-Verifier compatibility arm and the "no usable Verifier" machinery never apply to
it.

**The chain guard G(Task).** The execution connector's principal; every
principal that has ever claimed the Task (the `task.claimed` entry's
`metadata.assigneePrincipalId`) or authored a `handover.finish` on it, and the
current Assignee; every Agent ever bound to the Task as `implementer`, revoked
ones included; and the ancestors (stopping below the human Account) and
descendants of each of these. A human Account is never in G. The `verify` arm
of the exact Verifier refuses when the Verifier is not a person and is in G;
a human Account Verifier is never refused. The same predicate decides the
completion check, the reject/run gate, native review and the Connector wake's
`verify` ring.

**The `verifier-agent` arm.** A bounded exception to AZ-26, ratified through
C10 = B: an active, non-legacy Agent bound to the Task as `verifier`, whose
parent is the Task's `service` Verifier, minted under an active, unexpired
Warrant held by that parent, with neither the Agent nor the Verifier in G,
holds `read` and `verify` on that Task. It is a Task-role arm on the acting
identity in both evaluators, not a grant, and not capped by own() rules. An
Approval-minted Agent has no Warrant and never takes it.

A verifier Agent's `tasks:write` buys only its own `verify` act on its bound
Task (AZ-A10 clause 11c; anything else is refused `403 VERIFIER_ACT_CAP`
before any handler), with one exception on that same Task: the Report link
door's `POST /tasks/{id}/report-links` and
`POST /tasks/{id}/report-links/{reportId}/unlink`. Their handler then decides
link and unlink standing as for any caller, so a `verifier-agent` links, and
unlinks on the Verifier basis, including evidence of record (a completed Task
stays the account owner's, as for every caller). On any other
Task, and for every other act, the cap is unchanged.

**The `shepherd-agent` arm** (Task Role Model Shepherd execution delta v2,
E1190/E1194). A second bounded exception to AZ-26: an active, non-legacy
Agent bound to the Task as `shepherd`, whose parent is the Task's CURRENT
Shepherd, an active Connector, minted under an active, unexpired Warrant held
by that Connector whose scope ceiling names `tasks:shepherd` (a NULL ceiling
never qualifies), holds `read` and `shepherd` on that Task. Every condition is
read again on every request: changing the Shepherd, disabling the Connector, or
suspending, revoking, expiring or narrowing the Warrant ends it at once. The
arm adds no scope; the Agent's own credential still needs `tasks:shepherd`.

A shepherd-bound Agent is a **Shepherd run**. Its bound ceiling is `read` and
`shepherd` only (`release` is not in it; the person or Connector Shepherd keeps
`release` through its own arm), and every act it sends, on every protected
route over REST and MCP, meets a default-deny cap before the route ceiling, the
point stage and any handler. Exactly these pass, on its own bound Task:
`POST /tasks/{id}/arm`, `/park` and `/rearm` with an empty body; `PATCH
/tasks/{id}` with a non-empty subset of `autoStart`, `model` and `thinking`
(one of the seven efforts); `POST /tasks/{id}/stream` with exactly the
guidance body `{content, provenance: authored, entryType: guidance, eventType:
guidance, metadata: {kind: guidance}}`; `POST /tasks/{id}/brief` and `POST
/principals/me/brief` with an empty body; and `POST /telemetry/events`.
A run only RAISES the implementer's effort (card 59a908da, owner rulings E1253
and E1254: people are trusted, only Agents are restricted). Inside the Task's
row lock its `thinking` is compared with the effort the implementer runs with
(the implementer profile's `effort`, else the Task's `thinking`) in the one
effort order `none < minimal < low < medium < high < xhigh < max`; a lower
value is refused `403 SHEPHERD_EFFORT_LOWER_REFUSED` naming both values and
saying that the Task's owner or an administrator can
lower it, with nothing written, the model included. An equal value passes as an
ordinary update that leaves the effort unchanged, and an unset (NULL) effort
ranks below `none`, so setting any level on it is a raise. Models are not
ranked. A person Shepherd, and a Connector Shepherd acting as itself, may
change effort in either direction.
Everything else is refused `403 SHEPHERD_RUN_ACT_REFUSED` without reading the
target: `/roles`, `/recover`, `/release`, `/guide`, `/claim`, `/finish`,
verdict and subtask routes, Reports, grants, `roleProfiles`, `effort`,
`executionProfile`, `status`, any other Task. Reads are not acts. A run's
re-arm is admitted only when, inside the Task's row lock, the Task is To Do
with no Assignee (binding condition C1); otherwise `409
SHEPHERD_RUN_REARM_TODO_ONLY`, so a run never lifts a `stuck` Task and never
clears a claim. From an unclaimed To Do the run-retry budget still applies.
Shepherd acts are not inputs of the chain guard G(Task).

A shepherd Agent is minted under a Warrant only (`via: approval`, the
omitted-`via` Approval fallback and a session mint are `422
SHEPHERD_MINT_WARRANT_ONLY`), by the Task's current Shepherd (`409
NOT_THE_SHEPHERD`), which must be a live Connector (`422
SHEPHERD_MINTER_NOT_CONNECTOR`) holding the Warrant itself (its parent
Account's Warrant answers `404 WARRANT_NOT_FOUND`), whose scope ceiling names
`tasks:shepherd` (`403 SHEPHERD_WARRANT_SCOPE_REQUIRED`; a NULL ceiling is
refused for this role only). A mint may ask for a shorter Agent life with
`maxAgeHours` (1 to 168); it only ever shortens the Agent's life: the Agent lives the lesser of the request and the Warrant's own limit, or the 24-hour default when the Warrant sets none.

### Default Verifier

A Project, and each of its
Phases, may name a **default Verifier** that new Tasks inherit.

- **Inheritance at creation.** Inside the creating transaction, after the
  inbox-phase decision and the Shepherd stamp: an explicit
  `verifierPrincipalId`, then the default of the Phase the Task lands in, then
  the Project default, then none. The role rows are written through the same
  role writer as `PATCH /tasks/{id}/roles`, capped by the creator as assigner
  (AZ-A10 clauses 1(c) and 5), and `verifierSource` records where the value came
  from: `explicit`, `inherited-phase`, `inherited-project`, or `assigned` (the
  roles route or a Blueprint). Clearing the Verifier clears the source. Tasks
  created before migration 155 carry `null` (unknown); nothing is backfilled.
- **Explicit at creation.** `POST /tasks` (and so `relayhall_task_create`)
  accepts `verifierPrincipalId` only when it equals the Project default or the
  default of a non-archived Phase of the same Project and that principal is
  usable; anything else is refused `422 VERIFIER_NOT_ALLOWED` and no Task is
  created. No other role field is accepted on creation.
- **Never a refusal for an inherited default.** A default that is not usable
  when the Task is created is left unset; the create answers `201` with a
  `DEFAULT_VERIFIER_UNUSABLE` warning naming the failed arm.
- **Never a reassignment.** Changing a default, or disabling, terminating or
  revoking the principal it names, never touches an existing Task. The usable
  predicate reports it instead.
- **Who sets a default.** `PUT /projects/{id}/default-verifier` and
  `PUT /phases/{id}/default-verifier`, never the generic `PATCH`, which the
  MCP plane reaches. A login session only (a bearer is refused `SESSION_ONLY`,
  audited), of root, an administrator, or the person who owns the Project (a
  Phase resolves to its Project's owner). The route ceiling is `authenticated`
  and the point stage asks `write`; the handler is the gate. Both routes
  answer a caller who can read the object but is not root, an administrator
  or the person owner with `403 DEFAULT_VERIFIER_REQUIRES_OWNER`, audited
  `denied`. On the Phase route that caller
  holds read on the Phase or read on its Project; a restricted Phase takes
  nothing from its Project, as for every read. The point stage still refuses
  such a request and hands it to the handler marked refused, so the handler
  can only refuse it: nobody gains an act. A caller who cannot read the object
  gets the concealed `404 RESOURCE_NOT_FOUND` on both routes, with no audit
  row. On a Group-owned
  Project only root or an administrator set it in v1 (AZ-A12 clause 6). A Group
  and a non-legacy Agent are refused as values by name, and the principal must
  pass arms 1-3 below at write time (`422 DEFAULT_VERIFIER_UNUSABLE` names the
  arm). Every write is audited `project.default_verifier.set` or
  `phase.default_verifier.set` with the previous and next value, the standing
  and the session; every refusal is audited `denied` with its code.

**The usable predicate** (`services/VerifierUsability.ts`) decides whether a
Task's Verifier can judge it. All four arms must hold: **principal** (set,
`active`, not a Group); **chain** (the delegation chain is alive: every link
active and, for a delegated principal, a live credential; legacy identities are
exempt as the evaluator exempts them); **scope** (`tasks:write` survives the
chain intersection on at least one live credential, one credential at a time,
never a union; an Account answers with its role-derived set); **independence**
(the Verifier is not the Assignee). There is no "paused" principal state:
pausing a Connector means disabling it or revoking its credentials, and the
chain arm fails. The same function answers the Review warning, the create
warning, the default write, the `verifierUnusable` list filter and the morning
census (that filter over To-Do and Review).

**Review without a usable Verifier is warned about, never refused**. A move into
Review (`PATCH /tasks/{id}`, `relayhall_task_move`), `POST /tasks/{id}/finish`
and a create directly in Review answer as before, plus `warnings[]` with
`VERIFIER_NOT_USABLE` and the failed arm; the text is folded into the existing
`warning` string. Each warning is audited `task.review.verifier_warning`.

**Consequences to know.** Because the Verifier must differ from the Assignee,
a Project's default Verifier cannot claim a new Task of that Project
(`self_review`) until a Shepherd or administrator changes that Task's
Verifier; a session that is both the worker and the default Verifier has its
claims refused. **Reopening** a completed Task does not re-resolve the default
and keeps `verifierSource`; the Verifier arm still grants `read` and `verify`
by identity. The AZ-A10 clause 7 role rows for the current holders are not
re-created on reopen today, for inherited Verifiers exactly as for assigned
ones; the repair of that gap covers both.

### Role execution profiles name a runnable unit

A per-role execution profile (`roleProfiles.implementer`, `.shepherd` and
`.verifier` on `POST /tasks` and `PATCH /tasks/{id}`, and the Project and
Phase defaults on `PUT /projects|phases/{id}/default-role-profiles/{role}`)
that names a Connector is checked the way the implementer's
`executionProfile` is (Task Role Model v1.4 section 3.1): `services:invoke`
on the credential (`403 PROFILE_INVOKE_REQUIRED`, before any lookup) and on
the Service (`403 SERVICE_INVOKE_REQUIRED`), and the descriptor version is
pinned (omitted = the current one; a retired pin is `409
PROFILE_DESCRIPTOR_RETIRED`). A `unitRef` must be runnable for the caller,
by the same check unit dispatch uses: the Connector's unit dispatch is on
(`403 CONNECTOR_TOOL_DISABLED`), it is published, it is shared with the
caller's Account (`403 CONNECTOR_TOOL_NOT_SHARED`) and the caller holds a
usable grant and `services:invoke` on it (`403 TOOL_ACCESS_DENIED`); and the
unit must be declared by the current descriptor and by the pinned version.
A descriptor that declares no units admits no `unitRef`. An undeclared unit
on a role profile is `422 INVALID_UNIT_REF` (the implementer's
`executionProfile.unitRef` keeps `422 UNIT_NOT_IN_DESCRIPTOR`); a `unitRef`
without a `serviceId` is `422 INVALID_UNIT_REF`. Nothing is written on a
refusal. REST, MCP (`relayhall_task_create` / `relayhall_task_update`) and
the CLI (`--role-profile ROLE:service=...,unit=...`, and `project` / `phase
set-default-role-profile --service ... --unit ...`) reach the same
validator; the defaults stay off MCP. A default copied onto a new Task was
checked when the default was written; it is not checked again at copy time.

### Role scopes at the route stage

`tasks:shepherd` and `tasks:verify` are role scopes, not write scopes. A
credential that holds one of them without `tasks:write` passes the route
stage of a `tasks:write` route only for its role's own acts. The route stage
judges the method, the path and the whole request body
(`backend/src/utils/taskRoleActShapes.ts`). If the request is not one of the
shapes below, the scope does not substitute, and the request is refused
before any handler with `403 FORBIDDEN` (`details.requiredScopes` names
`tasks:write`). Nothing is written. A body that mixes an allowed field with
any other field is refused whole. A credential that holds `tasks:write` is
not affected.

A `tasks:shepherd` credential may:

- `POST /tasks/{id}/arm`, `/park`, `/rearm`, `/recover` and `/release`. The
  handler forces a release only for the Task's own Shepherd.
- `POST /tasks/{id}/stream` with a guidance entry. The entry's type fields
  (`kind`, `entryType`, `eventType`, `metadata.kind`) must include at least
  one, and every one present must be exactly `guidance`. A guidance marker
  beside another type, such as `{kind: "guidance", eventType: "handover.note"}`,
  is refused.
- `PATCH /tasks/{id}` with only `model`, `thinking`, `effort`, `autoStart`,
  `roleProfiles.implementer.model` or `roleProfiles.implementer.effort`.
  It may also send the reassignment through `executionProfile` (optionally
  with `executionWarrantId` or `roleGrantExpiresAt`). The writer still
  requires `services:invoke` for it (`PROFILE_INVOKE_REQUIRED`).
- `PATCH /tasks/{id}/roles` with exactly `verifierPrincipalId` (a non-null
  id). It may add `roleGrantExpiresAt` to date that assignment (AZ-A10
  clause 6), never the date alone. This act is admitted only for the
  Task's current Shepherd. Another caller without `tasks:write`, including
  a Shepherd-scoped Connector of the owning Account, is refused
  `403 TASK_SHEPHERD_REQUIRED`.

A `tasks:shepherd` credential may not change the title, description,
status, priority, notes, tags, Subtasks or success criteria. It may not
change the Verifier's or the Shepherd's profile or the implementer's
Connector fields. On the roles route it may not change the Shepherd, clear
the Verifier or set `verificationNone`. `POST /tasks/{id}/guide` also needs
`tasks:write`; a Shepherd-only credential posts guidance through the stream
route above.

A `tasks:verify` credential may:

- `POST /tasks/reviewer/{id}/run`, `/reject` and `/escalate`.
- `POST /tasks/{id}/subtasks/{subtask}/approve`, `/reject` and `/escalate`.
- Link and unlink through the Report link door (`/tasks/{id}/report-links`).
- `PATCH /tasks/{id}` with exactly `{"status": "completed"}`.

A `tasks:verify` credential may not change any other field, and it has no
act on the roles route. In every case the object stage and the handler
still decide whether the caller holds the role on that Task. The route
stage only decides that the request is the role's kind of act.

## Visibility and grants

Exact-id grants are evaluated before type-wide grants. `admin` implies all object actions and `write` implies `read`; `use` and `invoke` are separate capability verbs and never imply disclosure or mutation.

Point decisions and collection narrowing are two adapters over this same
order. The list adapter generates one SQL condition for the candidate ids and
composes the grants substrate's active-grant condition, including exact-id,
typed-wildcard and expiry semantics. It does not perform one authorization
query per row. Skills, Personalities and Services are shared registries for
authenticated readers; mutations still require their write/admin authority.

A Phase inherits its Project visibility by default. Exact and type-wide Phase
grants are additive: adding a grant never suppresses inherited access and never
changes policy mode. Confidentiality and deliberate blind-testing exceptions
use the explicit `PATCH /phases/{id}/access` admin operation with
`{ revision, restricted, reason }`. Restricted mode suppresses ordinary
inherited visibility, while applicable explicit grants still authorize access.
Project owners, administrators, and orchestrators retain oversight. Every mode
change is attributed in the append-only `phase_access_events` ledger; ordinary
Phase edits cannot change the mode.

Because a restricted Phase suppresses what its Project lends, reading a Project
never reads a restricted Phase in it. These surfaces ask the Phase read decision
for each Phase row, not the Project's: `GET /phases`, `GET /projects/{id}/phases`
(after the Project's own concealment, archived rows included only on
`includeArchived=true`), the Phase anchors of `GET /warrants/{id}/linkage`
(type and id stay, name and status are concealed), the Map's Phase identities
(`GET /tasks/graph`), project-altitude Briefs and the approvals hub view's Phase
names. A Project anchor of the same linkage asks the Project read decision the
Project lists ask and is concealed the same way. `listPointParity` measures
against PostgreSQL that both Phase lists answer exactly what `GET /phases/{id}`
answers for a Project reader with and without `phases:read`, an exact Phase
grantee and a Project owner; that the linkage names a Phase or Project anchor
only when its point route reads it; and that the Map carries no restricted Phase
of a readable Task.

A compiled Brief asks the same Phase read decision for the Task's Phase: the
task altitude (`POST /tasks/{id}/brief`, both formats, and
`relayhall_brief_compile` with a `taskId`) and the project altitude with a
`taskId` (`POST /projects/{id}/brief`). A caller the decision refuses (a caller
who holds the Task but not its Phase, a reader of the Project included) gets the
Phase's id, `"restricted": true` and one fixed sentence saying the Task sits in
a restricted Phase, and nothing of its name, goal or description. A grant on the
Phase is how that context is given. The decision is the shared one, unchanged:
an Agent's read defaults to its bound Task's context (the Task, its Phase and
its Project, on the acting identity), so an Agent bound to the Task reads that
Phase and its Brief shows it, exactly as `GET /phases/{id}` answers it. No actor
compiles fail-closed (the Phase is concealed), and a failed decision refuses the
compile (`503 PHASE_LOOKUP_FAILED`). `listPointParity` measures each altitude
and transport against `GET /phases/{id}` for the same caller.

One surface still returns a Phase's name without asking the Phase read
decision: the raw `GET /approvals` list (without `view`) returns an access
request's `relatedPhaseName` as read with the row, to the principals that list
already shows the request to (the requester and the principals it hangs from,
administrators for the kinds they decide, and root).

### Dependency blocking bit (`blocked`, owner ruling `E1244`)

Every Task carries a single boolean flag `blocked` (`true` when at least one
upstream dependency is unsatisfied — see `TaskManagerDB.dependencySatisfied`,
`completed` or `archived` with disposition `completed`). Under owner ruling
`E1244`, this one-bit disclosure is an accepted exception to strict dependency
concealment: `blocked` is computed across **all** upstream dependency edges of
the Task whether or not the caller may read every upstream Task, whereas every
identifying dependency list and embedded summary (`dependsOn`, `blockingTasks`,
`dependentTasks`, `/dependencies`, and quoted dependency data in compiled
Briefs) remains strictly narrowed to Tasks the caller may read.

Every surface where `blocked` appears follows this same rule:

- `GET /tasks` (`routes/tasks.ts` list projection) and `GET /tasks/board`
  (`TaskManagerDB` + `narrowTaskColumns`)
- `GET /tasks/{id}` (`TaskManagerDB.isTaskBlocked` + `narrowTaskAnswer`), plus
  the `lifecycleAccess` hint
- Task write answers (`POST /tasks`, `PATCH /tasks/{id}`, and subtask status
  transitions in `routes/tasks.ts`)
- Dependency routes (`GET /tasks/{id}/dependencies` and
  `POST /tasks/{id}/dependencies` in `routes/tasks.ts`)
- Task response normalization (`TaskManagerDB`) and WebSocket `task.created` /
  `task.updated` enrichment and dependent-task fan-out (`services/websocket.ts`)
- Brief generation (`utils/promptTemplate.ts`, emitting the fixed warning not to
  begin dependency-blocked work without naming hidden dependencies) and the
  native-review dependency gate (`services/NativeReviewService.ts`)
- Task detail Relations panel (`TaskDependenciesField`): when `blocked` is true
  and no visible dependency explains it, the dashboard renders a plain
  non-identifying notice (`Blocked by work you cannot see.`) without disclosing
  blocker count, ID, title, or Project.

## Route coverage

The server has one protected-router registration funnel. A structural test fails if a protected mount bypasses the shared predicate or if the public allowlist grows without an explicit manifest edit. The deliberate public entries are the API root, health, authentication, pre-login configuration, the plugin proxy, and the public plugin Theme stylesheet.

Tasks, Projects, Phases, Reports, Skills, Personalities, and Services use point and list object authorization. The current Plugin registry is route-ceiling-only: it is keyed by manifest names while the grant store uses UUID object identifiers. The Phase-4 Plugin object conversion owns closing that declared seam.


## Knowledge writes (RB-11 Governor v0)

**Knowledge repositories (repository map, RM-1).** The scope object
`knowledge-repositories` (`read | write | admin`) is required by the
`/knowledge-repositories` family alone. Reading lists only records whose map
the caller's Account reads (a member of an attached Group, or a read grantee of
an attached Project's compartment on the record's Service), the records it
registered, or every record for `:admin`; an unreadable record is concealed as
not found. An attach needs two authorities, checked at decision time: (R) over
the record, its registrant or `knowledge-repositories:admin`; and (T) over the
target, a Project's owner (a person, or the live owners of the Group that owns
it), `projects:admin` or a Project administrator, and for a Group a live owner
row or an administrator login session. A private record's target must lie in
its credential's audience ceiling, never waived. A login session holding both
attaches directly with a step-up; otherwise the attach is a
`knowledge.repository_attach` change request decided by a holder of the
authority the requester lacks; nobody decides a request they filed unless they
hold both. Declarations of forge hosts and credential references are
`knowledge-repositories:admin` on an administrator login session with a
step-up; bearers never declare. `admin` never reaches an Agent (§5.2 rule 3);
read and write reach an Agent only when minted to it.

`knowledge-contents:write` is the knowledge plane's write verb, a separate
grant beside `knowledge-contents:read`: neither satisfies the other, and only
the three `POST /knowledge-writes/{propose,preview,commit}` routes require it.
It is role-derived like every mintable non-admin scope, so login sessions of
ordinary roles carry it, exactly as they carry the read scope.

**Agents (answer E2).** An Agent holds it only when its mint names it
explicitly, inside the requesting Connector's own effective set (the T2
ceiling, `MINT_EXCEEDS_REQUESTER`). It is not in the Agent-layer exclusion set
that keeps `knowledge-contents:read` off Agents, and it is never inherited: an
Agent minted without it is refused at the route. An Agent always writes in its
bound Task's context. **E2 binds edits too:** no edit in place adds the
scope to an Agent credential — root included — on the session door, the
decide of a filed request or the agent's door; each is refused
`AGENT_SCOPE_MINT_ONLY` with a denied audit row, and an Agent that needs the
scope is a fresh mint that asks for it. A Connector credential may still gain
it by edit in place.

**The write arm set**, evaluated per act before anything is signed: the caller
principal is active and resolves to an Account; a credential or a live login
session is present; the write scope is held; the source is live and
knowledge-capable; the source is visible to the caller and inside the caller's
`service` selector (the read rule, administrators included, `root` excepted);
and the source is write-capable (an owner-plane write endpoint, claims mode
`asserted`, and a descriptor write block). Every failure but the last is one
uniform `refused`; a source the caller can read that accepts no writes is
`source_not_write_capable`.

**What the core attests.** The signed write assertion names the Account (by
pairwise subject), the verb, and the Task context the core verified itself. The
source decides which compartments that Account may write and who will read the
note; the core enforces who is asking, never where the note may go.

**Fail closed.** The write audit is the opposite of the read audit: a row that
cannot be written fails the act, and the source is not dialed. Preview and
commit are bound to the principal that proposed, by the core's own audit row.

## Knowledge source access read

`GET /knowledge-source-access/{id}` (the Knowledge page's Access tab) is a read
authority of its own. Before it only root listed grant rows (`GET /grants`); it
opens a bounded view of compartment grants to two more readers, and to nobody
else:

- **Root and administrator login sessions** read every row of every capable,
  unretired knowledge source except the board's own: the exported Projects, their
  compartment grants with who added them and whether each is delivered, the
  account selection (mode and count), the personal-consent count and the writer
  list in its administration view.
- **A Project owner** is a session on the change-request **owner tier, exactly**
  (`projects:write` on the session plus an owner source: the Project's owner, or an
  owner or manager of the Group that owns it; a write grant, a Task role or plain
  visibility confers nothing). It reads only its own Projects, each marked exported
  or not, their grant rows with the subject's label, the operation, the expiry, the
  approval id and "added by" as `system` or `person`, and the writer list as id and
  label. It never receives a personal-consent count, the account selection, a
  subject id, a delivery reason, an approval's export state or the name of the
  person who added a row. It addresses only a source of its own
  `GET /knowledge-sources` set that a `knowledge.compartment` request accepts.
- **Any other session** gets `200` with empty rows, never a 403, so the route is not
  an oracle over the source registry.

**On every plane** (owner ruling E548 carries the read to MCP and the CLI) the
route ceiling is `services:read`, and every caller first reads the source through
its OWN authority, the decision `GET /services/{id}` makes; a source it cannot GET
is the same 404. **The administrator view follows the person** (owner ruling
E612): root, an administrator login session, and an **administrator bearer** get
it. An administrator bearer is an `rh_` credential, evaluated live per request,
that is either an administrator Account's own credential (the Account parentless,
human, active, its role `admin`, `operator` or `orchestrator`, holding
`services:read`) or a Connector of such an Account (bound to no Task) that is its
appointed Main or whose effective scopes carry `services:admin`. An Agent is
never one (`*:admin` never reaches an Agent, and an Agent link refuses the
test), and a non-administrator cannot hand `services:admin` to a Connector.
Every other bearer gets at most the **owner view**, computed through
its own effective authority (own ∩ parent: its scopes, including
`projects:write`, and its own objects), and its chain-root Account must resolve
and be active. The CLI signed in with `relayhall login` is a login session and
reads as one. The legacy API key is refused
`KNOWLEDGE_SOURCE_ACCESS_REQUIRES_SESSION` before anything is read, and a bearer whose
Account chain does not resolve, or whose Account is not active, is refused
`PRINCIPAL_REQUIRED`. The owner tier is enumerated from the caller's own predicate,
never from a list of candidate ids. The board source, a source outside the viewer's set, an
unknown id and a malformed id answer one identical `404 KNOWLEDGE_SOURCE_NOT_FOUND`.
The viewer is decided by the server from the authentication, never by a request
parameter. The read changes nothing and is not audited.

## Knowledge statistics read

`GET /knowledge-source-statistics` (the status panel's recorded figures) has the
audience rule of design section 3.4: **estate-wide for root and administrator login
sessions, the caller's own searches for everyone else**. The route ceiling is
`services:read` on every plane (the figures disclose no content, so they do not
take `knowledge-contents:read`, whose object is the contents disclosed). The estate is root's, an
administrator login session's and an **administrator bearer's** (owner ruling E612,
as for the Access read above): every other `rh_` bearer, a root bearer of a
non-administrator and an administrator's other Connectors or Agents included,
reads only the rows its own principal wrote (an Agent never its parent
Connector's), over the sources of its own `GET /knowledge-sources` set, and its
chain must resolve to an active Account
(`PRINCIPAL_REQUIRED` otherwise). A login session that is not an administrator's
reads its own Account's rows and those of the Account's own Connectors and Agents
(owner ruling E563): the principals of kind Connector or Agent whose parent chain
ends at that Account (owner ruling E577: a principal of any other kind under it, and
anything under that, is not counted), read from the stored chain by the server,
never another Account's and never a principal the Account does not parent; a
disabled or terminated Connector's or Agent's past searches stay counted (owner
ruling E575: history, not access); a session that resolved to a parented principal
reads only that principal's rows. The Sources tab's per-source line
(`GET /knowledge-source-status/{id}`) follows the same rule through the same
server-side walk (owner ruling E574), and its bearer arm the same own-principal
rule (owner ruling E548), plus the bearer's own point read of the source. A Connector or an Agent never reads its parent
Account's or a sibling's rows. The source list of the own arm is shown only to a
caller that passes the route ceiling of `GET /knowledge-sources`
(`knowledge-contents:read`, asked with the scope map's own predicate); a caller
holding `services:read` without it gets its own queries per day and no source, so
this read never names a source the caller's own source list would refuse to
name. The legacy API key and the reports key are refused
`KNOWLEDGE_STATISTICS_REQUIRES_SESSION`. A source outside the caller's set is absent
from the answer, so the read is not an oracle over the source registry. The audience
is decided by the server from the authentication, never by a request parameter. The
read changes nothing and is not audited.

## Shared-area writer list

A knowledge source's organisation-wide **shared area** is readable by everyone
the source admits; only the Accounts on its **writer list** can write it. The
list is a governed core object, one per knowledge source and scope (today only
`organisation`), and the core delivers it to the source inside the signed
lifecycle snapshot (`shared_writers`). An empty list means nobody writes the
shared area.

**Who may read it.** `GET /knowledge-shared-writers` is a `services:read`
disclosure: every human role holds the scope, and a Connector or Agent holds it
only when granted. It answers the source, the scope, each listed Account's id
and label, and `youCanWrite` for the caller's own Account (the chain-root
Account of a Connector or Agent). The provenance of each row (who added it,
when, the reason, the expiry) is the administration view, answered only to the
sessions that may change the list.

**Who may change it.** Adding or removing an Account is a **login-session act
for root or an administrator** (`admin`, `operator`, `orchestrator`): the route
ceiling is `authenticated` and the handler decides, because the gate is the
authentication kind plus a role, which a scope string cannot say, and because an
`operator` holds no `root`. A bearer credential or an API key is refused
`SHARED_WRITER_REQUIRES_SESSION`; any other session
`SHARED_WRITER_REQUIRES_ADMINISTRATOR`. Both refusals are audited. **No Access
profile reaches it:** its Access surface, "Shared-area writers"
(`settings.shared-writers`), is registered `always-self` like the Access
manager, so the Access-surface arm is never consulted for it and no Access
bundle names it. It is not `locked`, because a locked surface is root-only and
the ruling admits an administrator.

**Every change** names an Account (a parentless, active human; a Connector, an
Agent, a Group or a service identity is refused `SHARED_WRITER_NOT_AN_ACCOUNT`,
and a database trigger refuses them too), carries a reason of 20 to 2,000
characters, and burns a **step-up** bound to `knowledge.shared-writer.add` or
`knowledge.shared-writer.remove` and that Account, in the same transaction as
the write. Every refusal runs before the step-up is spent. Each change writes
one `audit_events` row (`knowledge.shared_writer.add` or `.remove`) with the
list before and after, the reason and the step-up token id, and sends an id-only
notice to the enabled notification endpoints.

**Expiry.** A row added directly never expires unless the administrator sets
`expiresAt`. A row past its expiry is gone from the list
and the snapshot at once; the 60-second sweep removes it and audits the removal
as actor `system` (`knowledge.shared_writer.expire`).

**What the source receives.** The snapshot names only Accounts that are also
exported, active, human Accounts in the same snapshot, so a listed Account the
export does not carry, or one disabled since, is simply absent and never makes
the source refuse the snapshot. The exporter renews the snapshot every 15
seconds and the source reads it every 5 seconds, so a change takes effect in
about 20 seconds, at the next write verb after that.

**Over MCP** an agent can only read the list
(`relayhall_knowledge_shared_writers_list`); no tool changes it. **Asking to be
added** is a change request of target type `knowledge.shared_writer`: a
Connector files it on `POST /delegation/access-requests`, root or an
administrator approves it with one step-up, and the row it adds names its
approval and always expires. The MCP filing action is `relayhall_access_request`
with kind `change`.

## Change requests (the universal change request)

Every authority change a person can make in Settings is also requestable as
an Approval of kind `change`, for any Account or Group the filer may name
(design ratified; migration 158; the first targets are `grant.rows`,
`grant.edit`, `grant.revoke`, `credential.scopes`, `credential.issue`,
`knowledge.compartment` and `knowledge.shared_writer`). Filing changes no
authority.

**A plugin capability** (`plugin.capability`) is one non-view capability on one
plugin for one Account. It is the deployment plugin file's per-Account list or a
live `plugin_access_entries` row, read at each host proxy request, so a decided
row bites with no restart and stops at its expiry. `view` stays the file's or the
default's; a row never gives it. An Account asks for itself, root and an
administrator name any Account, and root or an administrator login session
decides with step-up, the loaded manifest the only ceiling. Availability is still
ANDed after the capability, so a row does not open a plugin that is off.

**A note erasure** (`knowledge.note_erase`; note erase design v1.4, owner
rulings E784-E786 and E794; migration 189) asks that one note of one native
knowledge source be physically erased. It is filed by the note's owner Account,
or its own Connector or Agent, or by an administrator: a principal holding
`services:admin` with admin reach on that source (`authorizedIds(..., 'admin')`),
never an Agent. The owner is read from the core's own write audit (a committed
or `commit_unverified` write of that ref sha on that source, every row naming
one Account), so absent, not-yours and not-administered answer one `404`. It is
decided by tier `account`: only that owner Account, on its own stored login
session, with step-up and `knowledge-contents:write`; root, administrators and
the owner's Connectors and Agents never decide it, and the owner's own filing is
lifted from the self-decision rule for this target only. There is no direct
door: no route removes a note's bytes. Approving it signs an erasure order (a
token of type `rh-knowledge-erasure-order+jwt` on the knowledge assertion
keyset, valid 7 days) that a person runs on the source's host; the core erases
nothing. The signed order is returned only by the session reads under
`/approvals`, never to a requester's status read, an event or an audit row.

**A document erasure** (`knowledge.document_erase`; document door design v1.2
section 10, owner ruling E536, card DD-7; migration 190) is the same request for
one original document (`doc/<32 hex>`) of a source whose descriptor declares
`erasure.kinds` `['note', 'document']`. The owner is read from the write audit's
DOCUMENT commits only (a commit whose intent row carries a document proposal
marker), and a note erasure reads note commits only, so neither target reaches
the other kind's records. It is decided by the document's owner Account alone,
on its own stored login session, with step-up and `knowledge-documents:write`.
Approving it signs the same erasure order. The requester and the owner are told
what the run erased and that no copy remains reachable through this record;
only root or an administrator session reads whether the bytes were retained
because another record references them.

**A request for a new source** (KA-4 part C, owner rulings E622 and
E629-E635; migration 177) is a `knowledge.source_register` change with an
empty change: anyone the door admits files it, an Agent included, and it adds
no authority. Its key is the sha256 of its own normalised reason, so filing
reads nothing about the registry and the same words from another Account never
collide. Approving it writes nothing (`APPROVAL_WRITES_NOTHING`). It closes as
`fulfilled` only inside a registration that cites it (`fulfils`), when the
person registering holds the register target's own decider arm: root or an
administrator on a stored login session (the break-glass session registers but
does not close it). Closing is not a decision of the request, so no
self-decision case applies to it; it never reaches MCP or a bearer. Its filer
reads `fulfilled` and its time, never the decider, the real request or the
step-up, and the Service only when it is in her own `GET /knowledge-sources`
set.

**Standing to ask** is computed live from the filer's chain-root Account: root
and an administrator (`operator`) may name any grantee and any target; an
ordinary user names its own Account, within its role's ceiling, for the
targets open to it (rows on objects, credentials of its own Connectors, a
compartment read on a Project it can read). A Connector or Agent files within
its Account's tier. The owner tier (a Project person owner or a Group owner)
decides and files within its scope.

**What a filing may name.** Every object a change filing names is read through
the filer's own live authority, and one it cannot read is answered exactly as
an absent one (the point-stage rule above): a compartment's Projects, a
grant's resource object and a knowledge source by the object read decision; a
principal-plane object (an Account or Group grantee, a credential's holder, a
target Connector, a grant's grantee) as its own inside the filer's Account
subtree and otherwise by the directory read (`principals:read`, never for an
ordinary user). The refusal is `TARGET_NOT_FOUND` for a target and
`GRANTEE_NOT_FOUND` for a grantee, with the same body either way. `grant.rows`
names objects the filer may not yet read, since that is what it asks for: it
files on an unreadable object exactly as on an absent one, and the held-row
check and the `before` rows read only the objects the filer reads.

**Who decides.** A login session only (`SESSION_ONLY` for a bearer), with one
step-up bound to (`approval.decide`, id): root or an administrator login
session, and a ROOT session alone for `grant.edit` and `grant.revoke` (the
`/grants` surface keeps `root` on every method). The decider must still be an
active, non-legacy Account acting as itself, and is refused
`SELF_DECISION_REFUSED` when its Account or a principal under it is the
requester's Account, the grantee or a member (by any source) or steward of a
Group grantee, the target principal, or a principal the approved change
names. A root or administrator session (roles admin and operator) on a stored
login session is the one exemption: those cases are lifted, it decides with the
same one step-up, and the decision's ledger is stamped `selfApproved: true`
with `selfCases`. Bearers stay `SESSION_ONLY`, Agents never decide, the
break-glass session is not exempt, and the executor's own refusals still hold
(an administrator never changes her own role). The decision applies the change through the
executor of the direct act with the decider as the standing principal; that
executor accepts the decision's own consumed step-up as its evidence and never
consumes a second token.

### My requests: the chain read (card `aa3f2a58`)

`GET /approvals?view=mine` (login session only) lists a request iff its
requester is the viewer or a descendant of the viewer by parent link — the
Account, its Connectors and their Agents — evaluated live at read time. It is
narrower than the approvals self-scope on purpose: the administrator arm (every
kind), root's full view, the scoped-decider arm and the Tool-manager arm add
nothing here; that wider view stays on the approvals hub. The subtree text is
one function (`approvalSubtreeCondition`) shared with the self-scope, so the two
cannot drift. Concealment: the page carries no count or hint of hidden rows; a
`filedBy` principal outside the chain answers exactly as an id that does not
exist (the same status, headers and body); a cursor is only a keyset, and the
chain is applied again on every page, so a cursor replayed by another session
gives it only its own rows. Each row is the requester's projection: a change
through the requester view (never the decider, never the relationship diff),
the grantee named by handle only where the requester projection names it (a
legacy grantee only when it is the viewer), and task, phase and project titles
only where the viewer may read the object. `decidableByYou` is the decide
route's own rule; the row carries no decision control, and withdrawing stays the
filer's own act. The bearer status read (`GET /delegation/access-requests`,
MCP `relayhall_access_request` `status`) takes `scope=subtree`: the caller and
its own descendants (a Connector and its Agents; an Agent is its own subtree),
never a sibling Connector or the parent Account, with the same rows and no
`decidableByYou`.

## Human archive and restoration

A current active parentless human Account may file a Task with its canonical
Task WRITE authority and a live login session. Archive is not independent
approval: ordinary `user` Accounts retain their existing automation role and
cannot complete new work. The manager checks session expiry/revocation and
snapshot ceilings, the current Account role, and exact object authority after
locking the Task. Viewer, unknown, retired, Agent, Connector and service
identities receive no human exception. No grant or role is created by filing.

The exception accepts only an archive status and optional archive reason;
mixed assignment, arming, child or completion edits retain their usual guards.
Single archive, bulk archive and status PATCH share the transactional writer.
Denied bulk entries remain concealed and unchanged. Completed-only bulk archive
rechecks that source state under the same write lock; a concurrent move back to
Review or To Do returns `NOT_COMPLETED` without filing the now-ineligible Task.
The single archive operation retains its supported any-status behavior.

Supported undo derives the prior state from server-written archive history
under the same lock. It does not accept a client-selected target or restore
marker. Restoring a prior canonical Completed state preserves its original
completion timestamp (including a legacy null), review history and child
history; it does not manufacture or demand a new verdict. The completed archive
disposition must agree, but a disposition inferred only from finished children
is not proof of prior whole-Task completion. Missing or contradictory history
returns `TASK_RESTORE_PROVENANCE_REQUIRED` without writing. Active archive
metadata is cleared on undo, while attributed history is retained. Ordinary
new completion remains subject to the independent Verifier checks.

Restoration uses the unique newest status-history transition, which must enter
Archived. It never skips a later status change to reuse an earlier archive cycle.
Missing, tied or undated latest status evidence causes a typed refusal, including
when archive disposition was inferred from completed children. This compares
history within its database clock; it does not equate application and database
timestamps or invent a new completion verdict for legacy work.

## Connector holds (the Budgets design, owner ruling E492)

The core keeps a hold switch per connector; it never computes a budget. A
budget plugin (or a person) decides "hold this connector, reason R" and the
core enforces it. The core never reaches into a runtime: a hold is enforced
only when the harness calls the board.

- **A hold** is a `connector_holds` row: the connector, its owning Account,
  the holder (an Account's hold Connector, the connector's own Account in a
  login session, or an administrator in a login session), a short reason code
  and text, an optional expiry and whether it holds the connector's Agents
  only. At most one open hold per connector and holder; the connector is held
  while any open hold is in force (no expiry, or an expiry still in the future
  on the database clock).
- **Who is held.** A request whose delegation chain carries a Connector link
  (a service link with a parent) with a hold in force: the Connector and every
  Agent under it. An agents-only hold applies to the Agents, and to the
  Connector's own Agent mints and collects (the act that starts an unattended
  run). Login sessions, an Account's own bearer, API keys and legacy
  identities are never held.
- **The gate** sits in the shared authorization middleware, before any handler
  and before the route ceiling, so it applies to every protected REST route and
  every MCP tool. A refused request answers `423 USAGE_HOLD` with the
  connector, each hold's reason and its release route. The answer names no
  other object, so a concealed not-found stays concealed and a hold never
  widens anything. The hold read is made once per request; a failed read lets
  the request pass and is logged (fail open).
- **Refused while held:** every request except GET and HEAD (but `GET
  /tasks/next` is refused), a route whose scope is a `:read` scope or the
  `authenticated` sentinel (the session bootstrap and knowledge queries among
  them; but `POST /delegation/agent-mints` and its collect are refused), and
  this allow-list: lease heartbeat and release; native execution heartbeat,
  close and cancel and native review cancel; Task release, stream, notes,
  Reports, references and finish; a Task PATCH (or batch) that only parks it
  (status ideas, todo or stuck, autoStart false, blockedReason, notes); Report
  writes; telemetry ingest. The verify act waits like other progress. The one
  classifier is `utils/connectorHoldClassifier.ts`, and a census over the route
  registry fails on any mutating route it allows that is not on its reviewed
  table.
- **Set** (`POST /connector-holds/batch-set`) is all or nothing over the
  connectors of one Account, by an administrator or the connectors' own
  Account in a login session (bearers are refused `SESSION_ONLY`). **Clear**
  (`POST /connector-holds/batch-clear`) is the holder's own act on its own
  holds, with reason `reset` or `budget-removed` only; a person never clears
  (`HOLD_RELEASE_REQUIRED`). The Account's own hold Connector (below) sets
  and clears for a budget plugin, on that Account's connectors only.
- **Release** (`POST /connector-holds/{id}/release`) is how a person lifts a
  hold: a login session with no delegation link and a step-up bound to
  (`connector.hold.release`, the hold id). The connector's own Account releases
  holds a plugin or the Account opened; only an administrator releases a hold
  an administrator opened. A release closes the hold and writes a release
  window; while it is open, the same holder setting the same connector again is
  refused `HOLD_RELEASED_UNTIL` unless it states a new crossing.
- **Reads:** `GET /connector-holds/self` (the caller's own chain, `tasks:read`;
  the MCP tool `relayhall_usage_hold_get`), `GET /connector-holds` and
  `GET /connector-holds/{id}` (`services:read`; the list is the MCP tool
  `relayhall_usage_hold_list`, owner ruling E603): an administrator login session
  reads every hold, an Account (session or its own bearer) the holds on its own
  connectors, a Connector or its Agent the holds on that Connector; anything
  else is the same 404 as an unknown id. A hold in force is an Action Center
  item (kind `hold`) for its Account and administrators, and every set, clear,
  release and expiry is a Timeline row for the same readers.

### The hold Connector and `holds:write` (slice H2)

- **The scope.** `holds:write` is the vocabulary amendment A-n of the Budgets
  design, ratified with it. A credential that carries it carries no other
  scope (`HOLDS_WRITE_EXCLUSIVE`, at issuance and at any edit), it never
  reaches an Agent (`AGENT_EXCLUDED_SCOPE`, at the Agent mint and at
  issuance), and it is required by exactly one route family,
  `GET /connector-holds/holder/*` (a census over the route registry fails if
  any other route acquires it). A viewer's ceiling is `:read` only, so a
  viewer never holds it.
- **Enrolment.** `POST /connector-holds/enrolment` is the Account's own login
  session (no delegation link) with a step-up bound to
  (`connector.hold.enrol`, the Account); a viewer is refused
  `HOLD_ENROLMENT_READ_ONLY_ROLE`. It creates a Connector of that Account,
  records it as the Account's hold Connector (one live enrolment per Account)
  and issues its one credential: exactly `holds:write`, pinned to REST
  (`api`), the secret shown once for the plugin's own secret store.
  `POST /connector-holds/enrolment/leave` (step-up bound to
  (`connector.hold.leave`, the enrolment)) revokes every credential of the
  hold Connector and closes the holds it opened (`budget-removed`).
- **The holder.** A request acts as an Account's hold Connector only when it
  is a bearer on a two-link chain (the Connector directly under a person's
  Account), the credential it presented carries exactly `holds:write`, its
  chain still reaches that scope, and a live enrolment names exactly that
  Connector and Account. Anything else is refused `HOLD_CONNECTOR_REQUIRED`
  on the holder reads and `SESSION_ONLY` on set and clear, as before. The
  holder sets (holder kind `plugin`) and clears (`reset` or `budget-removed`,
  its own holds only) on its own Account's connectors; a foreign connector is
  the same 404 as an unknown one. It never releases: a person does.
- **The hold Connector itself is exempt.** Setting a hold on it is refused
  `CONNECTOR_HOLD_EXEMPT`, and the gate never finds a hold on it in force.
  Because it is exempt it may never carry work: its credentials carry exactly
  `holds:write` by any issuance path, and no Agent is issued under it
  (`HOLD_CONNECTOR_SCOPES_FIXED`). It is kept out of My connections. An
  administrator's rotation (`POST /credentials/{id}/rotate`) is an exact copy,
  so it keeps exactly `holds:write` and the `api` pin. An Account demoted
  below a write role (to a viewer) loses `holds:write` from its chain, and its
  hold Connector then sets, clears and reads nothing.
- **The reads** (design 3.3), each narrowed to one Account, are served to the
  holder under `holds:write` at `GET /connector-holds/holder/{connectors |
  observations | rollups | release-windows | readings}` and to the Account's
  own login session under `services:read` at
  `GET /connector-holds/account/{observations | rollups | release-windows}`:
  the quota observations (each accepted reported window, with its
  `durationMinutes` when the source reports it), per-connector hourly usage
  rollups from stored telemetry envelopes (tokens by kind, requests, cost per
  currency; no Agent split), and release windows (the holder reads the windows
  of its own holds without the releaser's id). `readings` is the one batched
  read per evaluator pass. A foreign or unknown connector id selects nothing.
- **Planes.** None of this is on MCP, a stated omission. Enrolment and
  leaving are credential mutation, absent from MCP by design. The design's
  audiences for the reads (section 3.3) are the Account's hold Connector and
  the Account's own login session, and Accounts hold no bearer credentials
  (A17.1), so no principal that can call MCP is an audience. No MCP tool
  reaches the hold Connector family, whatever transport an administrator may
  loosen its credential to (it is issued pinned to REST). The CLI carries
  `relayhall holds enrol | leave | enrolment | observations | rollups |
  windows | readings`; the dashboard carries enrolment on My connections, and
  the dashboard plane for the reads is the Budgets plugin's own pages (design
  section 7, slices P1/P2).


### Reports follow Projects (`PAK-R1`, card `f2437acd`)

- **Runtime switch (`RELAYHALL_REPORTS_PROJECT_ACCESS`).** Project-scoped Report
  authorization and filing are controlled at runtime by
  `RELAYHALL_REPORTS_PROJECT_ACCESS` (`on` / `true` / `1` vs `off` / `false` /
  `0`; alias `RELAYHALL_REPORTS_FOLLOW_PROJECTS`), defaulting to `off` when
  unset until production Connector and Group Project grants (`N4` / `N5`) are
  seeded. Per-method environment overrides are also supported for staged
  verification and emergency isolation:
  - `RELAYHALL_REPORTS_PROJECT_ACCESS_AUTHORIZE_RESOURCE` (in-memory point evaluator `AuthorizationService.authorizeResource`)
  - `RELAYHALL_REPORTS_PROJECT_ACCESS_SQL_CONDITION` (SQL list and point predicate `AuthorizationService.sqlCondition`)
  - `RELAYHALL_REPORTS_PROJECT_ACCESS_SQL_RESOURCE` (`AuthorizationRepository.sqlResource('report')` Project coordinate exposure)
  - `RELAYHALL_REPORTS_PROJECT_ACCESS_REPORT_FILING` (`Q14 ★A` Project `write` enforcement on `POST /reports` and `PATCH /reports/{id}`)
- **Read rules (§3.2 Rules 1–7, `Q10 ★A`, `Q21 ★A`).** When enabled, a caller
  with `reports:read` may read a Report `r` if and only if at least one of the
  following holds (with a denied point read concealed as `404 REPORT_NOT_FOUND`):
  1. Non-delegated Administrator (`root` or `admin` / `operator` / `orchestrator`).
  2. Report author (`r.author_principal_id`).
  3. Holder of a Task role (creator, Assignee, Shepherd, Verifier, or active
     human Account ancestor in `evidence_audience`) on a Task linked to `r`.
     Under `E767` Q9, unlinking a Report from a Task removes it from the Task's
     active review evidence (`unlinked_at IS NOT NULL`) while the Task's role
     holders retain this read basis on the Report.
  4. Holder of an unexpired direct or wildcard `report` grant or Access Profile
     rule (`N5`), except `reports_reader`.
  5. Visibility and Project read decision:
     - If `r.project_id IS NULL`: `r.visibility IN ('public', 'shared', 'default')`.
     - If `r.project_id IS NOT NULL`: the caller passes the Project read
       decision on `r.project_id` (Project owner, Group Project owner member,
       Project grant or Access Profile, or a `shared` / `public` Project, active
       or archived per §3.2), **whatever `r.visibility` says** (amendment to
       §3.2, ratified E1006). A Report's label does not narrow a Project read:
       a Project reader reads every Report of the Project, Task Reports and
       handover Reports included. The label still decides Reports with no
       Project, and a `private` Report is closed again the moment it has no
       Project.
     - Either way the Report stays hidden while it links (source Task, Task id
       array or a live Task Reference) a restricted Task, or a Task in a
       confidential Phase, that the caller cannot read (B4). In memory this
       guard is decided only when every linked Task is supplied; otherwise the
       SQL predicate decides.
  6. Delegated Connector or task-bound Agent: a Connector's effective authority
     intersects its `own()` ceiling (including any `own(project)` selector, which
     both caps `report: all-of-type` on Project-attached Reports and admits
     Rule-6 Project-attached Reports for the selected Projects) with its Account
     owner's Project and Report reach; a task-bound Agent may also read Reports
     in its bound Task's Project
     (`bound-task-context`) provided its Account owner and every Connector
     between them pass the Project read decision on that Project and the
     restricted-link guard. Every delegated link whose `own()` is not `parent`
     (the acting Connector or Agent included) also applies its OWN
     restricted-link guard, built for its own authority, to everything its
     Account side admits: a Connector that cannot read a restricted Task does
     not read the Reports linked to it through its Account (row 2086790).
     Agents ⊆ Connector ⊆ Account.
  7. Report Account owner (`r.account_owner_principal_id`, person or active
     Group member).
  - **Soft-deleted Reports (card `e48fff86`, owner rulings E1247 and E1252).**
  A Report with `deleted_at` set answers only its **owner** and
  **administrators**, on every action and every plane. Every other arm above
  (grants and Access Profiles, Task roles and the Task evidence audience,
  Project read, visibility, object roles, Group owners) is closed on a
  tombstone, and such a caller gets exactly the answer a Report that never
  existed gives: the point read and every write conceal it as
  `404 RESOURCE_NOT_FOUND`, lists omit it from the page AND the count, with or
  without `include_deleted`, and the Access map, the Access Explorer, the
  authority preview, object access, Task Report lists and links, the event
  feed and the Timeline never name it.
  - Owner, for every action: the author (`r.author_principal_id`) or the
    account owner (`r.account_owner_principal_id`) equal to the caller; on a
    delegated chain, equal to the chain's Account link, under every link's
    `own()` cap as before. Person equality only: the members of an owning
    Group are not owners of a tombstone.
  - Owner, for READ only (E1252, "Account counts"): also the Account behind
    the Connector or Agent that wrote the Report, resolved up the delegation
    chain by `parent_principal_id` (Agent, its Connector, its Account) with
    the Account-subtree resolver (`accountSubtreeSql`) whatever the status of
    the Connector or Agent, so a revoked or terminated Agent's Account still
    reads it. Write, delete, archive, admin and hard delete keep the plain
    equality above.
  - Administrators: the non-delegated administrator roles and `root`; on a
    chain, an administrator Account link.
  - The rule is one conjunct of the shared predicate
    (`AuthorizationService.sqlCondition`), ANDed onto the whole decision and
    onto every source it reports, so the point decision, the list and count
    scope and every Access surface decide it identically; the in-memory
    evaluator applies the same rule to a resource carrying `deletedAt` and
    leaves a delegated chain to SQL. `include_deleted` (REST),
    `includeDeleted` (MCP `relayhall_report_get` / `relayhall_report_search`)
    and `--include-deleted` (CLI `report get|list|search`) only ask for
    tombstones; they never widen who may read one. Nothing restores a
    soft-deleted Report.
- **`Q21 ★A` (`reports_reader`).** When `RELAYHALL_REPORTS_PROJECT_ACCESS` is
    enabled, the legacy `reports_reader` key (`x-reports-read-key`) is capped to
    unprojected Reports (`r.project_id IS NULL`) only; Project-attached Reports
    return a concealed `404`.
- **Report filing and Project moves (`Q14 ★A`, `Q13 ★A`).** When enabled,
  filing a standalone Report into a Project (`POST /reports` with `project_id`)
  or attaching, moving, or clearing `project_id` on `PATCH /reports/{id}`
  requires Project `write` or `admin` on the target Project (and on the
  existing Project when moving or clearing), refusing with a concealed
  `404 PROJECT_NOT_FOUND` otherwise. Task Reports filed through
  `POST /tasks/{id}/report` automatically inherit the Task's Project, and Task
  creation (`POST /tasks`) remains at the Project `read` tier (`Q13 ★A`).
- **Four-plane administrator dry-run (`E537`, `N5`).** Root or an administrator
  can preview the exact before/after impact of enabling
  `RELAYHALL_REPORTS_PROJECT_ACCESS` without mutating state across all four
  planes:
  - REST: `GET /reports/access-dry-run` (alias `GET /reports/access-preview`)
  - MCP: `relayhall_reports_access_dry_run`
  - CLI: `relayhall reports access-dry-run [--json]` (aliases `relayhall report access-dry-run`, `relayhall reports-access-dry-run`)
  - Dashboard: **Access -> Preview Reports follow Projects** (`ReportsAccessDryRun`)


## Messaging Gateway `gateway_obo` Perimeter (`F8`, `E944`)

Under `authMethod === 'gateway_obo'` (`Bearer rhob_...`), every request carries a
synthetic 2-link delegation chain (`[syntheticOboLink, subjectAccountLink]`)
with `suppressAdministratorArm = true`, `role = 'agent'`, and optional venue
`venueProjectFilterIds`. All administrator arms in `AuthorizationService` are
skipped, multi-party rooms require an explicit `root`-bound venue clearance,
and out-of-perimeter or forbidden probes normalize to `403 GATEWAY_CLEARANCE_REFUSED`.
See [gateway-border.md](gateway-border.md).
