# Connectors

Connectors represent external harnesses, runtimes, and agents registered on
RelayHall as Service principals. For installation, pairing, and runtime health,
see [Connector Onboarding](connector-onboarding.md), [Service Registry](services.md),
and [CLI](cli.md).

## Selectability

Controls who may pick this Connector on Projects, Phases, Tasks, and Blueprints:

- **Personal:** Only the owning Account may select the Connector.
- **On approval:** Other Accounts may request use of the Connector through the
  approvals queue before runs start.
- **Shared:** Available for selection across the board.

Workspace-wide enforcement is governed by the platform selectability switch on
Administration -> Services (see [Service Registry](services.md#enforcement-switches)).

## Automation

Marks non-interactive or scheduled Connectors so Tasks and governance checks
distinguish headless automation from Connectors with a live human operator in
the loop. Connectors owned by non-person principals always carry the automation
mark.

## Object access

Caps which Projects, Tasks, or board rules a Connector and its minted Agents
may read or write (`own()` object cap). Main Connectors inherit their owning
Account's items automatically; ordinary Connectors start narrow and widen only
through governed [object access requests](grants.md).

## Transport pin

Restricts which transport plane accepts a Connector credential (`MCP`, `REST`,
or `Both`), enforced at credential authentication before route authorization runs.

## CLI handoff

Lets an authenticated Connector credential file an interactive CLI hand-off
request on behalf of its Account when a flow requires a signed-in login session
(see [CLI](cli.md)).

## Invoker disclosure

Controls what identity information RelayHall passes to a Connector when a human
or automation invokes a run (`GET` / `PUT /services/:id/invoker-disclosure`, see
[Service Registry](services.md#manage-services)):

- **Group list:** Only active Groups may be listed; non-empty disclosure reveals
  membership only within the approved Group set.
- **Subject mode:** `pairwise` (Connector-scoped pseudonymous subject) or
  `direct` (Account subject).
- **Handle and push:** Independent switches controlling whether the invoker's
  handle is included and whether RelayHall pushes disclosure assertions.
- **Authority:** Narrowing is immediate for the Connector owner or an
  administrator; widening requires an administrator login session with step-up
  or an approved `connector.invoker_disclosure` change request.
