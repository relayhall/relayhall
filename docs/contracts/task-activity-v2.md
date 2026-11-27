# Task activity contract v2: agent writes

When an agent last wrote to a Task. v2 is a new route beside v1
(`task-activity-v1.md`), which stays unchanged: v1 reports the Assignee's
attributed telemetry frames and promises that no principal is returned; v2
reports board writes an agent made over MCP and may name who made them.

## The rule

A Task is agent-active when the MCP action log (`mcp_action_log`) holds a row
that is all of:

1. `target_type = 'task'` and `target_id` is the Task (the per-tool
   allowlisted argument the action log already records);
2. `outcome = 'ok'`. Calls the bootstrap gate refused write no row; calls the
   board refused or that failed write `error`;
3. `board_write IS TRUE` (migration 194): the tool is a change tool
   (`toolEffect(tool) === 'change'`) and the call made at least one 2xx
   non-GET board request whose body was not a dry run and whose answer did not
   say that nothing changed. An answer says so when the retry middleware served
   it from its store (`Retry-Replayed: true`: a same-key retry ran nothing) or
   when it carries one of the no-change fields routes already return
   (`dryRun: true`, `alreadyLinked: true`, `claim.outcome: 'already_assignee'`,
   `recovery.outcome: 'replayed'`). The MCP server measures this itself in
   `callBoard`, on the call's own context; the caller cannot assert it. Rows
   written before migration 194 hold NULL and never count;
4. the tool is not housekeeping. `relayhall_task_archive`,
   `relayhall_task_restore`, `relayhall_task_account_owner_change`,
   `relayhall_task_dependency_add` and `relayhall_task_dependency_remove` are
   left out by name at read time (`TASK_AGENT_WRITE_EXCLUDED_TOOLS`);

and the newest such row is younger than nine minutes (`TELEMETRY_STALE_MS`,
540000 ms). Age of nine minutes or more is `stale`; no such row is `none`.

Never counted: reads (introspection tools such as `relayhall_task_get`), the
bootstrap verb, dry runs, refused writes, `relayhall_report_create` (its Task
link is an array, not a target) and `relayhall_report_update` (it targets the
Report). Agents link evidence with `relayhall_task_report_save`, which counts.

Only logged callers appear: a caller with a Connector in its chain (the
Connector or an Agent under it) whose Connector's current descriptor declares
telemetry tier `presence` or `full`, inside a live bootstrap epoch. Tier-`none`
connectors, Account-plane credentials, calls before bootstrap, and everything
done over REST, the CLI or the dashboard are not in the log and never count.

## Read surface

`GET /tasks/agent-writes?ids=<comma-separated UUIDs>` keeps v1's frame: the
`tasks:read` ceiling and the shared batched Task read predicate; at most 100
raw ids (duplicates count), normalised to lower case and de-duplicated; unknown
query fields, repeated `ids` arguments and invalid UUIDs refuse with
`400 INVALID_ACTIVITY_IDS`; ids the caller may not read are omitted, exactly as
absent ones are, never answered `none`; `Cache-Control: no-store`; one query
for the bounded set; a failed read is `503 TASK_AGENT_WRITES_UNAVAILABLE` with
a fixed error. No new scope, no `telemetry:read`.

Response: `success`, `observedAt` (the API process clock), `staleAfterMs`
(540000) and `writes`, one item per readable Task:

```
{ taskId, state: 'active' | 'stale' | 'none',
  at: <ISO-8601 time> | null,
  by: { kind: 'connector' | 'agent' | 'hidden', label: string | null } | null }
```

`at` and `by` are null for `none`. No principal id, tool name, argument or
payload is returned.

**Who.** `label` is the Connector principal's display name, else its handle,
as the Sessions page shows it; for a row written by an Agent under that
Connector it is `<connector> run agent`. It is filled only when the caller
could read that row on the Sessions page: the caller's scopes satisfy the
telemetry read ceiling (`services:read`) and the row's Account is the caller's
own Account, or the caller is root. Administrators are narrowed like everyone
else. Otherwise `by.kind` is `hidden` and `label` is null; the time still
shows. A label is untrusted text: render it as text, never markup or a link.

## Clock

`at` is the API process clock when the call settled, after the handler, and
`observedAt` is the same clock. Clients keep v1's five-second skew tolerance,
twenty-second request deadline, monotonic expiry and hidden-page pause.

## Planes

- REST: `GET /tasks/agent-writes`, in the OpenAPI document.
- MCP: `relayhall_task_agent_writes_list { ids }`, introspection plane,
  `tasks:read`, through the same route.
- Dashboard and CLI follow this response.

## Known limits

- Who is the Connector, not the lane: every lane on one Connector reads as one
  name; run Agents read `<connector> run agent`.
- A write is not a heartbeat: an agent thinking for fifteen minutes without a
  write reads `stale`.
- The Verifier's own writes count; the label says who.
- Action-log rows can be dropped under load (at most eight writes in flight).
- History starts at migration 194; rows older than the telemetry retention
  bound (90 days by default) are swept.

## Pull-only

v2 reads only rows the board wrote about calls to its own MCP server, plus one
boolean the board measures on its own routes. It starts nothing, sends nothing
to a harness and reads no runtime.
