# Automated task Verifier

RelayHall includes a deterministic backend preflight — the automated task
Verifier — for tasks handed to `review`. It validates the **shape and minimum
evidence package** before a human or independent Verifier signs off. It does not run code, inspect a workspace,
use an LLM, or semantically decide that every acceptance criterion is true.

## Trigger path

1. An implementer hands off with `relayhall review <task-id>`.
2. The task enters `review`.
3. `ReviewerHeartbeatService` polls at
   `REVIEWER_HEARTBEAT_INTERVAL_MS` (default 15 seconds).
4. A changed review fingerprint invokes `TaskReviewerService.runReview()`.
5. The result and evidence snapshot are appended to review history.

A deterministic `pass` means **preflight passed**, not final acceptance.
Human/orchestrator or separately equipped QA remains the completion boundary.

## Pass contract

The preflight requires:

- the task is in `review`;
- review subtasks form a contiguous slice after a completed/skipped prefix;
- explicit `successCriteria` (or legacy `definitionOfDone`) exist;
- at least one linked review report exists—session references alone do not
  prove an implementation attempt;
- linked evidence contains no unresolved failing test/build signal;
- when criteria mention testing, build, compile, lint, or type checking, a
  positive signal is present in a linked report.

Signal extraction is deliberately conservative and line-oriented. It is not a
semantic criteria-to-evidence matcher. Ambiguous or mixed evidence should be
rejected or escalated to a Verifier rather than “explained” into a pass.

## Outcomes

- `pass` — structural/evidence preflight passed; work remains in `review`.
- `reject` — return to `in-progress` and increment `attemptCount`.
- `escalate` — move to `stuck`, set `needsReview=true`, record history, and emit
  the configured stuck notification.

`maxRetries` defaults to 3. The backend review timeout defaults to five minutes
via `TASK_REVIEW_TIMEOUT_MS`.

## CLI

- `relayhall review <task-id>` — hand off only.
- `relayhall review <task-id> --run-reviewer` — force the deterministic
  preflight through the API.
- `relayhall reject <task-id> --reason "..."` — structured rejection with
  attempt tracking.
- `relayhall review-escalate <task-id> --reason "..."` — explicit Verifier
  escalation directly to `stuck` without advancing review attempts.

## Verifier scope and read boundary (`(B2)` / `Q15 A`)

Verifier-role Agents are minted with `tasks:verify` (forbidding `tasks:write`;
active pre-migration `tasks:write` Warrants remain grandfathered until expiry or
revocation). RelayHall Core enforces strict write/action separation via
`bound_task_role = 'verifier'`, `G(Task)`, and server-written (`server_written = TRUE`)
current-round checks; Core does **not** impose a board-wide read fence confining a
Verifier solely to the bound Task and its linked Reports. Claim and finish rows
written before migration `214` (so `server_written = FALSE` only because of the
column default) still count against the chain guard `G(Task)` and the `(B1)`
"every claimant and finisher" check, so a Connector that worked a Task directly
before `214` cannot verify it afterwards; they never count as positive `(B1)`
evidence, and client-authored rows written after `214` never count at all.

## Evidence expectations and disposition contract

A linked report should identify the exact candidate, address each criterion,
state commands and observed results, identify unresolved limitations, and point
to externally stored artifacts by reference. Do not write “passed” when a test
is failing or omit a known negative signal.

When a task accumulates multiple linked reports across rework attempts or
qualification rounds, `TaskReviewerService` evaluates each linked report using an
explicit disposition contract (`current_pass`, `current_failure`,
`resolved_historical`, `conflicting`, `inaccessible`, or `informational`):

- **Unresolved current failures (`current_failure`)** — a failing test or
  runtime line in a linked report rejects the task unless that report is
  superseded through a recorded link (below). Each line is judged on its own
  words: a report's title, its summary, a section heading (`## Background`,
  `## Root cause`, …) and words that call a line historical never turn a
  failing line into resolved evidence. The only in-line resolution is a line
  that itself says the check then passed ("failed, fixed, now passing").
- **Resolved historical evidence (`resolved_historical`)** — an older failing
  report is superseded only through a **supersession link the server
  records**: a Task Reference of kind `report` whose `targetId` is the newer,
  superseding report and whose `metadata.supersedesReportId` names the older
  one. **Recording the link is a verify act** (owner ruling E762): only the
  task's Verifier, or the account owner or its Main, may record it; an
  identity that implements or executes the task (the claimant or Assignee, the
  executing Service, a finisher, an implementer Agent and their delegation
  chains) is refused, as is any other caller, administrators included. The
  point stage refuses a caller without the `verify` act (`403 FORBIDDEN`) and
  the handler refuses an implementation seat or a caller that is neither
  Verifier nor account owner (`403 SUPERSESSION_LINK_FORBIDDEN`). A Task
  Reference without `supersedesReportId` keeps the ordinary Task write
  authority. The server records the link only when both are live reports, the
  older one is already linked to the task, and the newer one was created after
  it; Task References are never edited afterwards, and each carries the
  principal who recorded it. At review time a stored link counts only while
  its recorded writer still holds that standing (a row written by an
  implementer, directly or before the rule, is ignored), and only when the
  superseding
  report is accessible, not archived, carries a positive test/build signal, no
  unresolved failing line and no unresolved handover question, and was created
  strictly after the superseded one. A newer report's mere existence, a recorded
  rejection, an archived status, a commit SHA and prose naming the older report
  never supersede it. The superseded report stays linked and unchanged; its
  signals are recorded in `evidence.resolvedTestSignals`, and its disposition
  reason names the link and who recorded it. Record a link on any plane:
  `POST /tasks/{id}/references` with `{"kind": "report", "targetId": "<newer>",
  "label": "…", "metadata": {"supersedesReportId": "<older>"}}`, the MCP tool
  `relayhall_task_reference_create` with the same fields,
  `relayhall task-reference add <task> --kind report --target-id <newer>
  --label … --supersedes <older>`, or **Mark superseded** beside a current
  failure in the dashboard's Verifier evidence panel (offered only when the
  Task read's `supersessionLinkAccess.allowed` is true for the viewer).
- **Conflicting or ambiguous evidence (`conflicting`)** — a report with both
  passing and unresolved failing lines, or two current reports on the same
  candidate SHA that disagree, fail closed and reject the task.
- **Inaccessible or restricted evidence (`inaccessible`)** — linked reports that
  cannot be read by the caller fail closed and reject the review run.
- **Dry-run invariance (`dryRun: true`)** — dry runs evaluate the full
  disposition contract without incrementing `attemptCount`, mutating task
  status, or appending to `reviewHistory`.

When acceptance depends on a browser, repository checkout, secret-backed
integration, hardware, or another privileged system, run an **independent
external Verifier** with the required tools. That Verifier files the durable
report; the core preflight only validates the board-resident package.

## Regression coverage

Backend tests cover:

- valid report-backed preflight pass;
- review-slice readiness rejection;
- session-only evidence rejection;
- unresolved failing-test rejection;
- test-required criteria without a positive signal;
- missing-criteria escalation;
- heartbeat deduplication and reject/fix/pass flow;
- bounded retry escalation;
- concurrent-attempt verdict authority.

## Deployment notes

Heartbeat state is stored at `REVIEWER_HEARTBEAT_STATE_FILE` (default
`/data/reviewer-heartbeat-state.json`). A task that remains in `review`
after preflight pass is not reprocessed until its fingerprint changes.

The Verifier must never receive host workspace, runtime-home, transcript, vault,
or browser mounts in core. Privileged verification belongs in a separately
controlled worker identity.
