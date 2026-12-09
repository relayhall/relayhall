# Approvals

Approval requests let non-administrators propose governed changes — such as
Connector agent minting, object access, Group membership edits, or Connector
invoker disclosure — and give Account owners, root, and administrators one
audit-logged place to review diffs before approving or denying.

- **Who decides:** Root and administrators decide all eligible requests; Account
  owners decide their own Connectors' agent-mint requests and owner-scoped rules
  (see [Authorization](authorization.md)).
- **Self-approval guard:** Requesters cannot approve their own requests outside
  bounded administrator stored-session exceptions (see [Grants](grants.md) and
  [CLI](cli.md)).

## Collect window

After an agent-mint or credential approval is granted, the Connector has **24
hours** to collect the new credential once.

- The existing credential stays active until collection completes or expires.
- Uncollected approvals expire automatically when the 24-hour collect window
  closes.

## Step-up

Deciding approvals requires a live login session and fresh identity
confirmation (`POST /auth/step-up`).

- **Batch confirmation:** Standard unedited approvals can share one sign-in /
  step-up grace confirmation (for example through `relayhall approval approve-batch`
  in [CLI](cli.md)).
- **Individual confirmation:** Denials, high-sensitivity targets (such as role or
  invoker-disclosure changes), and narrowed edits always require an explicit
  per-decision confirmation.

## Lifetime

Authority change requests carry an optional **edit lifetime** chosen at filing
and bounded at approval:

- **Standing:** Remains active until manually narrowed or revoked.
- **Task-scoped:** Automatically reverts when the linked Task ends (`completed`
  or `archived`).
