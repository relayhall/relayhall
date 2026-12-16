# The `relayhall` CLI and the REST/MCP contract

`cli/relayhall` is one standard-library Python 3 program (plus the small
`relayhall_*.py` helpers beside it). Every verb is a thin composition of the
same governed REST route an MCP tool composes, so the board decides every
write in one place and the CLI never re-decides it. This page maps each verb
to its route and tool, and states the conventions the verbs share.

Run `relayhall --help` (or `relayhall <verb> --help`) for the full flag list;
`relayhall --test` runs the embedded self-test, which the CLI suite also runs
(`cli/test_contract_parity.py`).

## Conventions

- **Authentication.** `--token`, then `RELAYHALL_TOKEN`, then the token cached
  by `relayhall login`. `--api` (or `RELAYHALL_API_URL`) names the board. For
  everyday work set `RELAYHALL_TOKEN` to a Connector credential (`rh_`): get one
  with `relayhall login --account <handle>` then `relayhall connectors create
  --name <name>`, or on the dashboard's Connect your agent. Accounts hold no
  credential, so `credential issue` on an Account (human or service) is refused
  before anything is sent and names `connectors create`. The CLI never reads a
  password from the environment: `relayhall login` (the break-glass sign-in:
  the deployment password, scope `root`, audited once an administrator exists)
  asks for it at a terminal prompt only, and caches the token in `token.json`
  readable by you only (0600).
- **Acts you approve in your browser (CLI hand-offs).** `approvals list`,
  `approvals show`, `approvals decide`, `grant remove`, `grant bulk-revoke`,
  `knowledge source register` and `shared-writers add|remove` never act on a
  bearer credential alone. The CLI asks with your requester credential
  (`RELAYHALL_TOKEN` or `--token` set to an `rh_` credential of your own
  Connector, enabled as a CLI hand-off requester on My connections, Advanced)
  and prints the confirmation URL, the pairing phrase and the body digest. You
  open the URL signed in to the dashboard as yourself, check that the page
  shows the same three words, and approve with a fresh step-up there. The code
  comes back to the CLI over a listener on `127.0.0.1` (or `[::1]`) at
  `/relayhall-cli/callback`; with `--no-browser` you type the eight-character
  code the page shows instead. The CLI then sends that one request once, with
  the body you approved. It keeps nothing on disk, takes no password, and
  refuses a confirmation URL on another origin than `--api`
  (`HANDOFF_URL_FOREIGN`). A list or show is a read hand-off: one confirmation
  (no step-up) for that one command. If the act's answer is lost the CLI never
  sends it again; `relayhall handoff status <id>` reads what the hand-off
  became for 10 minutes. See [api.md](api.md#cli-step-up-hand-offs-e560).
- **Signing in as yourself.** `relayhall login --account <handle>` signs in as
  that Account on `POST /auth/session` and keeps the session cookie, readable
  by you only, for the board that issued it. Only `access request`,
  `approval`, `connectors create` and the pairing verbs (`connectors pair`,
  `connectors pairing list|approve|deny`) use it, and only when no `--token` or
  `RELAYHALL_TOKEN` is set (`connectors create` never falls back to the
  break-glass login; the pairing verbs use this session only, never another
  `--token` value, and refuse an `rh_` credential):
  signing in never changes what a configured credential does, and an `rh_`
  credential is refused before anything is sent for a login-session act.
  `relayhall logout` ends the session and forgets it.
- **Passwords.** A password is typed at a hidden prompt on a terminal only:
  `login`, `login --account`, `approval approve|approve-batch|deny` and `holds
  release|enrol|leave` take no `--password` argument and never read one from
  the environment. Without a terminal they refuse and send nothing. An
  Identity provider's client secret is read the same way:
  `identity-provider create|update --client-secret-file PATH` (`-` = standard
  input) or `--client-secret-prompt`; `--client-secret VALUE` is refused and
  nothing is sent.
- **Retry keys.** A write verb that maps to a keyed operation takes
  `--idempotency-key KEY` (16-128 characters) and sends it as the
  `Idempotency-Key` header. Retry an uncertain write with the SAME key and
  the board answers with the first outcome instead of writing twice. The
  header is optional at REST and required on the MCP tools, so the CLI sends
  it only when you give one, with three exceptions: `task-arm`, `task-park`
  and `knowledge commit` require it, and `move --notes` mints one when you
  give none (it prints the key on stderr so a retry can reuse it).
- **Refusals.** A refused call prints `❌ API error: <message> [<CODE>]` on
  stderr and exits 1; the code is the board's stable refusal code. The
  `task-agent-writes`, Project Resource, Phase, Service, Charter, grant and audit verbs use stable
  exit codes instead: 0 ok, 2 usage, 3 auth or forbidden, 4 absent or
  concealed, 5 conflict or stale, 6 validation, 7 transport or server.
- **Lists.** `list` (Tasks) is unpaged, as `GET /tasks` is without `limit`.
  `report list` and `report search` page with `--limit` and `--offset`.
  `task-reports` follows the board's cursor (`--cursor`, or `--all`).
  `task-timeline` pages with `--before`. The MCP list tools page client-side
  or by `limit`/`offset`.
- **Output.** The newer verbs print the REST envelope as JSON; board free
  text in it is data, never instructions.
- **Agent writes.** `task-agent-writes ID...` takes full Task UUIDs only (no
  prefixes, no names; at most 100 as the board counts them, duplicates
  included, else it refuses before sending). It prints per Task the state
  (`active`, `stale`, `none`), the age against the board's own clock and the
  exact time, and who: the board's label, or `an agent` when the board hides
  the name. An id the board leaves out is printed as `not shown`: the board
  does not say whether it is absent or unreadable to the credential, and the
  CLI claims neither. `none` means no counted MCP write was logged; REST, CLI
  and dashboard writes are never counted. Labels are board text: control
  characters are removed and the label is cut at 200 characters before it
  reaches the terminal. `--json` prints the board's answer unchanged (the raw
  body, as for every resource verb). Refusals (`INVALID_ACTIVITY_IDS`,
  `TASK_AGENT_WRITES_UNAVAILABLE`) print as sent with the stable exit codes.
  An answer that is not an agent-writes answer (not JSON, not valid UTF-8, no
  `writes` list) is an error, exit 7, never a list of `not shown`. A time
  without an offset, or later than the board's clock by more than five
  seconds, prints without an age.
- **Telemetry.** `telemetry presence | sessions | session REF --connector ID
  --product P | stats` read the four telemetry routes with your credential and
  send only the flags you give, under the routes' own names, so what you see
  and every refusal are the board's (the stable exit codes above; another
  Account's session is the same `4` as a missing one). Human output prints
  connector names, model names and other reported strings with control and
  format characters removed, an effort only from the closed list `none`,
  `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `All tokens` beside
  the reported figures (each token counted once by translation and provider),
  with the part whose convention is unknown named. `--json` prints the board's
  answer re-encoded with every non-ASCII
  character escaped, refusals included. `--whose mine|all` on `presence` and
  `sessions` (card 89796bca) is sent only when given; the board's default is
  `mine` (your Account). `all` reads more only in a `relayhall login` session
  of an `admin` or `orchestrator` Account: credentials are never issued with
  root, so with `RELAYHALL_TOKEN` `all` prints the same rows as `mine`. The
  header line names the set the board answered (`whose mine` or `whose all`),
  and in the wide view each row names its owning account.
- **Error text.** Whatever the board (or anything else on the wire) writes
  into a refusal or an error (message, code, suggestion, rule, file and
  notFileable hints, names listed beside a refusal, an exception's message)
  is printed by every verb's human output with control, format,
  line-separator and lone-surrogate characters removed and nothing cut. A
  newline in that text prints as ` ⏎ ` and a tab as a space, so the board's
  text stays on the line the CLI's own marker starts and cannot print a line
  that looks like the CLI's. Suspected secrets are redacted before the
  newline mark is applied, so a newline between a key and its value does not
  let the value through. The CLI's own multi-line instructions (such as an
  "add this entry by hand" block from `connector install`) keep their line
  breaks. `--json` stays raw.

## Verb, route and tool

| CLI verb | REST route | MCP tool |
|---|---|---|
| `list [--status] [--project] [--phase] [--parent] [--priority] [--tag] [--query] [--include-archived] [--without-usable-verifier]` | `GET /tasks` | `relayhall_task_list` |
| `get ID` | `GET /tasks/{id}` | `relayhall_task_get` |
| `task-graph [filters]` | `GET /tasks/graph` | `relayhall_task_graph` |
| `task-agent-writes ID... [--json]` | `GET /tasks/agent-writes` | `relayhall_task_agent_writes_list` |
| `task-session-activity ID... [--json]` | `GET /tasks/session-activity` | `relayhall_task_session_activity_list` |
| `task-sessions ID [--active-only] [--limit N] [--offset N] [--json]` | `GET /tasks/{id}/sessions` | `relayhall_task_sessions_get` |
| `create TITLE [--idempotency-key] [--service ...] [--warrant] [--role-grant-expires-at [--role-grant-zone]]` | `POST /tasks` | `relayhall_task_create` |
| `update ID [--idempotency-key] [fields]` | `PATCH /tasks/{id}` | `relayhall_task_update` |
| `move ID STATUS [--notes] [--idempotency-key]` | `PATCH /tasks/{id}` (atomic `feedback`) | `relayhall_task_move` |
| `task-arm ID --idempotency-key` / `task-park ID --idempotency-key` | `PATCH /tasks/{id}` (`autoStart`) | `relayhall_task_arm` / `relayhall_task_park` |
| `archive ID` / `unarchive ID` | `POST /tasks/{id}/archive` / `unarchive` | `relayhall_task_archive` / `relayhall_task_restore` |
| `bulk-archive ID... [--reason] [--idempotency-key]` (mints and prints a key when none is given; the same key resumes a partial batch; exit 1 when the read-back finds drift) | `POST /tasks/bulk-archive` | `relayhall_task_archive_bulk` |
| `bulk-unarchive ID... [--reason] [--idempotency-key]` (mints and prints a key when none is given; the same key resumes a partial batch; exit 1 when the read-back finds drift) | `POST /tasks/bulk-unarchive` | `relayhall_task_unarchive_bulk` |
| `set-subtask ID SUBTASK_ID STATUS` | `PATCH /tasks/{id}/subtasks/by-id/{n}/status` | `relayhall_subtask_set` |
| `add-subtask ID TEXT [--position N] [--status S] [--idempotency-key]` | `POST /tasks/{id}/subtasks` | `relayhall_subtask_create` |
| `reorder-subtasks ID SUBTASK_ID... [--idempotency-key]` | `POST /tasks/{id}/subtasks/reorder` | `relayhall_subtask_reorder` |
| `rename-subtask ID SUBTASK_ID TEXT [--idempotency-key]` | `PATCH /tasks/{id}/subtasks/by-id/{n}/text` | `relayhall_subtask_update_text` |
| `task-success-criteria ID (--criterion ... \| --criteria \| --criteria-file)` | `PATCH /tasks/{id}/success-criteria` | `relayhall_task_success_criteria_set` |
| `task-stream ID` | `GET /tasks/{id}/stream` | `relayhall_task_stream_list` |
| `task-timeline ID [--filter] [--before] [--limit]` | `GET /tasks/{id}/timeline` | `relayhall_task_timeline_get` |
| `task-invoker ID [--run-id] [--ttl] [--decode]` | `POST /tasks/{id}/invoker-assertion` | `relayhall_task_invoker_assertion_get` |
| `task-append ID --content [--referenced-entry] [--idempotency-key]` | `POST /tasks/{id}/stream` | `relayhall_task_stream_append` |
| `task-reports ID [--scope] [--limit] [--cursor] [--pinned] [--all] [--report]` | `GET /tasks/{id}/reports[/{report}]` | `relayhall_task_report_list` / `relayhall_task_report_get` |
| `task-report ID --idempotency-key [--reconcile]` | `POST /tasks/{id}/reports`, `GET /tasks/{id}/report-operations/{key}` | `relayhall_task_report_save` / `relayhall_task_report_reconcile` |
| `finish ID` | `POST /tasks/{id}/finish` | `relayhall_task_finish` |
| `task-reference list ID` / `task-reference add ID [--metadata] [--supersedes REPORT_ID] [--idempotency-key]` | `GET`/`POST /tasks/{id}/references` | `relayhall_task_reference_list` / `relayhall_task_reference_create` |
| `task-report-link list ID [--unlinked]` / `task-report-link add ID REPORT_ID [--idempotency-key KEY]` / `task-report-link remove ID REPORT_ID --reason TEXT [--idempotency-key KEY]` | `GET`/`POST /tasks/{id}/report-links`, `POST .../report-links/{reportId}/unlink` | `relayhall_task_report_links_list` / `relayhall_task_report_link` / `relayhall_task_report_unlink` |
| `add-dep` / `remove-dep` | `POST /tasks/{id}/dependencies`, `DELETE .../{dep}` | `relayhall_task_dependency_add` / `relayhall_task_dependency_remove` |
| `task-account-owner get\|change ID` | `GET`/`PUT /tasks/{id}/account-owner` | `relayhall_task_account_owner_get` / `relayhall_task_account_owner_change` |
| `task-claim ID [--expected-assignment-epoch]` | `POST /tasks/{id}/claim` | `relayhall_task_claim` |
| `task-release ID [--reason]` | `POST /tasks/{id}/release` | `relayhall_task_release` |
| `task-recover ID --service CONNECTOR [--reason] [--warrant \| --role-grant-expires-at]` | `POST /tasks/{id}/recover` | `relayhall_task_recover` |
| `lease claim ID [--lease-seconds]` / `lease renew ID LEASE` / `lease release ID LEASE` | `POST /tasks/orchestration/{id}/claim`, `.../lease/{lease}/heartbeat`, `.../lease/{lease}/release` | `relayhall_lease_claim` / `relayhall_lease_renew` / `relayhall_lease_release` |
| `review ID [--run-reviewer] [--dry-run]` / `reject ID` | `POST /tasks/reviewer/{id}/run` / `reject` | `relayhall_review_run` / `relayhall_review_reject` |
| `native-generation ID ACTION` | `/tasks/{id}/native-executions/generations...` | `relayhall_task_native_generation` |
| `native-execution ID ACTION [--execution-id] [--payload-file]` | `/tasks/{id}/native-executions[/{execution}/{action}]` | `relayhall_task_native_execution` |
| `native-review ID ACTION [--review-id] [--payload-file]` | `/tasks/{id}/native-reviews[/inputs \| /{review}/{action}]` | `relayhall_task_native_review` |
| `brief ID` / `phase brief ID` / `project brief P` / `session-brief` | `POST /tasks/{id}/brief`, `/phases/{id}/brief`, `/projects/{id}/brief`, `/principals/me/brief` | `relayhall_brief_compile` |
| `report list\|search [--limit] [--offset] [--status] [--updated-since] [--sort] [--order] [--include-deleted]` | `GET /reports` | `relayhall_report_search` |
| `report get\|create\|update\|restore` (`create` takes `--idempotency-key`; `get` takes `--include-deleted`; `restore` takes `--json`) | `GET`/`POST`/`PATCH /reports`, `POST /reports/{id}/restore` | `relayhall_report_get` / `relayhall_report_create` / `relayhall_report_update` / `relayhall_report_restore` |
| `project list\|get\|create\|update\|archive\|unarchive\|context` (`create` takes `--idempotency-key`) | `/projects...` | `relayhall_project_*` |
| `project resource list\|get\|add-*\|edit\|archive\|restore\|replace` (`add-*` take `--idempotency-key`) | `/projects/{id}/resources...` | `relayhall_project_resource_*` |
| `charter get` | `GET /projects/{id}/charter` | `relayhall_charter_get` |
| `phase list\|get\|create\|update\|archive\|unarchive` (`create` takes `--idempotency-key`) | `/phases...` | `relayhall_phase_*` |
| `phase reorder PROJECT PHASE_ID... [--idempotency-key]` | `POST /projects/{id}/phases/reorder` | `relayhall_phase_reorder` |
| `skill list\|get`, `personality list`, `service list\|get` | `/skills`, `/personalities`, `/services` | `relayhall_skill_*`, `relayhall_personality_list`, `relayhall_service_*` |
| `service review-requests SERVICE` | `GET /services/{id}/review-requests` | `relayhall_service_review_requests` |
| `knowledge search\|get` | `POST /knowledge-queries`, `GET /knowledge-contents` | `relayhall_knowledge_source_search` / `relayhall_knowledge_source_get` |
| `knowledge open HANDLE` (prints the note's full-page reader link, `<dashboard>/knowledge/read?s=SOURCE&h=HANDLE`; the one read is the `get` read, so a handle you cannot read gets the same refusal; needs `RELAYHALL_DASHBOARD_URL` or a derivable dashboard address) | `GET /knowledge-contents` | none: the link is the dashboard's; agents read the note with `relayhall_knowledge_source_get` |
| `knowledge propose\|preview\|commit` (`commit` requires `--idempotency-key`) | `POST /knowledge-writes/propose\|preview\|commit` | `relayhall_knowledge_note_*` / `relayhall_knowledge_document_preview` / `relayhall_knowledge_document_commit` |
| `knowledge upload FILE [--target ... \| --group UUID] [--attached-to HANDLE] [--commit]` | `PUT /knowledge-writes/documents/propose` (streaming), optional `POST /knowledge-writes/commit` | `relayhall_knowledge_document_upload` (base64 up to 4 MiB decoded); CLI/REST for larger files; review/commit via `relayhall_knowledge_document_preview` / `_commit` |
| `knowledge download HANDLE -o FILE` | `GET /knowledge-contents` (256 KiB windows; verifies whole-file SHA-256 against `contentHash` before writing `-o FILE`) | none for the whole verified file; `relayhall_knowledge_source_get` reads the same authorized 256 KiB windows (uploads above 4 MiB stay on CLI/REST) |
| `knowledge status HANDLE [--source UUID]` | `POST /knowledge-sources/{id}/documents/status` | `relayhall_knowledge_document_status` |
| `knowledge resolve SHA256 [--source UUID]` | `POST /knowledge-sources/{id}/documents/resolve` | `relayhall_knowledge_document_resolve` |
| `knowledge retire HANDLE [--kind {note,document}] [--source UUID] [--task UUID] [--nonce N]` | `POST /knowledge-writes/propose` (`kind: "document", action: "retire"` or note retire) | `relayhall_knowledge_document_retire` / `relayhall_knowledge_note_propose` |
| `shared-writers list` | `GET /knowledge-shared-writers` | `relayhall_knowledge_shared_writers_list` |
| `knowledge-access SOURCE [--json]` | `GET /knowledge-source-access/{id}` | `relayhall_knowledge_access_get` |
| `knowledge-access [--json]` (no source: the sources you can use, why, and your own searches; E622) | `GET /knowledge-sources`, then `GET /knowledge-source-status/{id}` per source | `relayhall_knowledge_access_get` without `source` |
| `knowledge-statistics [--json]` | `GET /knowledge-source-statistics` | `relayhall_knowledge_statistics_get` |
| `knowledge-content-statistics SOURCE [--json]` | `GET /knowledge-source-content-statistics/{id}` | `relayhall_knowledge_content_statistics_get` |
| `telemetry presence [--whose mine\|all] [--window-days] [--limit] [--json]` | `GET /telemetry/presence` | `relayhall_telemetry_presence_list` |
| `telemetry sessions [--whose mine\|all] [--connector] [--product] [--include-short] [--offset] [--window-days] [--limit] [--json]` | `GET /telemetry/sessions` | `relayhall_telemetry_sessions_list` |
| `telemetry session REF --connector ID --product P [--events] [--json]` | `GET /telemetry/sessions/{ref}` | `relayhall_telemetry_session_get` |
| `telemetry stats [--window-days] [--limit] [--account ID]... [--group ID]... [--connector ID] [--model M] [--harness H] [--json]` | `GET /telemetry/stats` | `relayhall_telemetry_stats_get` |
| `telemetry series [--range] [--by] [--metric] [--account ID]... [--group ID]... [--connector ID] [--model M] [--harness H] [--json]` (`--by account\|group` and `--account`/`--group` for administrators) | `GET /telemetry/stats/series` | `relayhall_telemetry_series_get` |
| `stats subjects [--json]` | `GET /stats/subjects` | `relayhall_stats_subjects_list` |
| `stats work [--range R] [--by B] [--account ID]... [--group ID]... [--connector ID] [--project ID] [--action TOOL] [--json]` (`--by account\|group` and `--account`/`--group` for administrators) | `GET /stats/work` | `relayhall_stats_work_get` |
| `stats compare --subject TYPE:ID [--subject TYPE:ID]... [--range R] [--json]` (administrators; 2–6 `account:<uuid>`/`group:<uuid>` subjects) | `GET /stats/compare` | `relayhall_stats_compare_get` |
| `quotas report --file F [--json]` (one `rh.usage-quota/1` snapshot as the file holds it, `--file -` reads stdin; stored for the credential's own Connector; `conflict` prints and exits 5; F7-QUOTA S1) | `POST /telemetry/quotas` | `relayhall_usage_quota_report` |
| `quotas list [--json]` (the usage quotas reported for the Account at the head of the credential's chain; the core never enforces them, and no verb sets a limit) | `GET /telemetry/quotas` | `relayhall_usage_quota_list` |
| `limits get [PRINCIPAL] [--json]` (effective limits and headroom: each quota's limit, source `override`/`warrant`/`default`, window, used and left; your own by default; F7-QUOTA S2) | `GET /principals/me/quotas`, `GET /principals/{id}/quotas` | `relayhall_quota_get` |
| `limits set PRINCIPAL QUOTA LIMIT --reason R [--expires-at T] [--json]` (login session only, an `rh_` credential is refused before sending; a raise above the default is an administrator's, with a password step-up for `quota.override.set` on `PRINCIPAL:QUOTA`) | `PUT /principals/{id}/quotas/{quota}` | none (V-F7Q-1; an agent files `relayhall_access_request` with `principal.quota`) |
| `limits clear PRINCIPAL QUOTA [--json]` (login session; the owning Account or an administrator) | `DELETE /principals/{id}/quotas/{quota}` | none (V-F7Q-1) |
| `telemetry backfill [--product claude-code\|codex\|all] [--path] [--since] [--until] [--dry-run] [--reset-watermarks] [--json]` | `GET /principals/me`, `GET /services`, `GET /services/{id}/descriptor`, then `POST /telemetry/events/batch?mode=backfill` | none (connector/CLI historical backfill) |
| `knowledge-status SOURCE [--json]` | `GET /knowledge-source-status/{id}` | `relayhall_knowledge_source_status_get` (or `relayhall_knowledge_statistics_get` with `source`) |
| `knowledge-sources admin [--json]` (administrator: login session, or an administrator credential, E612; starts with the built-in default connector's status and next step, and tags its row `[default]`, E543) | `GET /knowledge-source-administration` | `relayhall_knowledge_source_administration_list` |
| `knowledge-digestion [--json]` (read-only administrator view of deployment embeddings, OCR, and transcription settings + honest badges; configuration edits stay on Administration -> Digestion in the dashboard, E1259) | `GET /knowledge-digestion-settings` | none (read-only via `relayhall_knowledge_source_administration_list` / source descriptor) |
| `knowledge-source-registrations list\|show ID\|return-bundle ID [--json]` (administrator: login session, or an administrator credential, E612; `list` starts with the built-in default connector's status, and with no registration yet prints its six set-up steps, E543) | `GET /knowledge-source-registrations[/{id}[/return-bundle]]` | `relayhall_knowledge_source_registration_list` / `_registration_get` / `relayhall_knowledge_source_return_bundle_get` |
| `whoami`, `principals [--limit N] [--offset N \| --cursor C] [--json]` (bare = the whole list) | `GET /principals/me`, `GET /principals` | `relayhall_principal_whoami`, `relayhall_principal_list` |
| `connectors list\|object-access ID (--all\|--none\|--project UUID\|--rules-file)` (login session; step-up on widening) | `GET /principals/me/connectors`, `PATCH /principals/me/connectors/{id}` | none (owner-plane session act; file via `connector.object_cap`) |
| `connectors create --name N [--slug] [--description] [--scopes] [--transport any\|mcp\|api] [--owner ACCOUNT] [--automation\|--person] [--json]` (named-Account session, `login --account`; the credential is shown once; default scopes = the dashboard's harness set) | `POST /services` (kind `connector`, `issueCredential`; registration and credential commit together) | none (a login-session act, like the Connect your agent wizard) |
| `connectors pair CONNECTOR --harness H [--platform P] [--from-credential ID] [--scopes] [--board ORIGIN] [--json]` (named-Account session, `login --account`; an `rh_` credential is refused; prints the pairing code once, inside the agent's setup prompt; see [Pairing a computer](#pairing-a-computer-from-the-cli)) | `GET /connectors/pairing/policy`, `GET /connectors/client/status`, `GET /principals/me/connectors`, `GET /principals/me`, `POST /connectors/{id}/pairing` (and `DELETE /connectors/{id}/pairing/{reservation}` when confirmation is off) | none (credential issuance stays off MCP) |
| `connectors pairing list CONNECTOR [--json]`, `connectors pairing approve CONNECTOR RESERVATION` (interactive terminal only; shows the device name and three words first; no step-up), `connectors pairing deny CONNECTOR RESERVATION [--json]` (named-Account session; an `rh_` credential is refused) | `GET /connectors/{id}/pairing`, `POST /connectors/{id}/pairing/{reservation}/approve`, `POST /connectors/{id}/pairing/{reservation}/deny` | none (credential issuance stays off MCP) |
| `access preview [--resource-type] [--limit] [--after]` | `GET /principals/me/effective-access` | `relayhall_access_preview` |
| `actions [list] [--kind] [--json]` (read only) | `GET /notifications/actions/owner` | `relayhall_action_items_list` |
| `access-request preview\|file\|status\|withdraw\|collect` | `/delegation/access-requests...` | `relayhall_access_request` |
| `access request preview\|file\|status\|withdraw` (login session, `login --account`) | `/approvals/requests[/preview]`, `/approvals[/{id}]`, `/approvals/{id}/withdraw` | `relayhall_access_request` (the bearer door) |
| `approval list\|show\|approve\|approve-batch\|deny [--lifetime --revert-at]` (login session; deciding takes a password step-up typed at a hidden prompt on a terminal; `approve-batch` approves 1–10 class `L`/`B` requests with one prompt and stored `session.json` + deterministic `User-Agent` parity, failing fast on SSO-only Accounts; see also `approvals`, the hand-off form) | `/approvals[/{id}]`, `/auth/step-up` (`approval.decide_batch`), `/approvals/{id}/approve\|deny` | none (deciding stays off MCP by design) |
| `approvals list [--status] [--kind]` / `approvals show ID` (a read hand-off you confirm in your browser; see also `approval`, the login-session form) | `POST /auth/cli-handoffs` (`approvals.read`), then `GET /approvals`, `GET /approvals/{id}` | none (hand-offs are off MCP by design) |
| `approvals decide ID approve [--edits-file] [--change-file] [--lifetime --revert-at]` / `approvals decide ID deny [--reason]` (hand-off; `--edits-file` is a JSON object of the drawer's edited fields, any other key refused before anything is sent) | `POST /approvals/{id}/approve`, `POST /approvals/{id}/deny` through `/auth/cli-handoffs` | none |
| `grant remove ID` (hand-off) | `DELETE /grants/{id}` through `/auth/cli-handoffs` | none (grant mutation is off MCP) |
| `grant bulk-revoke ID...` (hand-off; the dry run runs on the page) | `POST /grants/bulk-revoke` (`dryRun: false`) through `/auth/cli-handoffs` | none |
| `knowledge source register --bundle-file F [--slug] [--allowed-network ...] [--fulfils]` (hand-off; you confirm the fingerprint on the page) | `POST /knowledge-source-registrations` through `/auth/cli-handoffs` | none (trust mutation is off MCP, E549) |
| `shared-writers add\|remove [ACCOUNT \| --group GROUP] --reason R` (hand-off) | `POST /knowledge-shared-writers`, `POST /knowledge-shared-writers/remove` through `/auth/cli-handoffs` | none |
| `handoff status ID` (asks for the verifier) | `GET /auth/cli-handoffs/{id}/status` | none |
| `login --account HANDLE` / `logout` | `POST /auth/session` / `DELETE /auth/session` | none (MCP admits bearer credentials only) |
| `warrants` | `GET /delegation/warrants` | `relayhall_warrant_list` |
| `agent mint` (an `rh_` Connector credential: under a Warrant, or a request a person approves; minting as yourself is on the dashboard) | `POST /delegation/agent-mints` | `relayhall_agent_mint` |
| `credential reveal ID` / `credential revoke ID` | `POST /credentials/{id}/reveal` / `revoke` | `relayhall_agent_reveal` / `relayhall_agent_revoke` |
| `blueprint list\|get\|preview\|instantiate\|setup-preview\|setup` | `/blueprints...`, `/instantiations/{id}/setup...` | `relayhall_blueprint_*` |

The owner-plane verbs (principal and credential management, identity
providers, grants, Groups, appearance, audit) have no MCP tool by design:
identity, grant and Warrant mutation stay off MCP. The CLI hand-off verbs have
no MCP tool either (stated omission, owner ruling E560): MCP has no hand-off
route and refuses an act session, and deciding, grant mutation, deletes and
knowledge-source trust mutation are off MCP by ratified rule. Their four
planes are the dashboard (the act itself, and the confirmation page), the CLI
verb, and REST (the act's route and the hand-off routes); the act runs the
same handler with the same authority on each, and a target the person may not
read is the same not-found everywhere.

### Verifier changes and the Verifier role profile

`relayhall task-roles ID --verifier P` (also `--clear-verifier` and
`--verification-none true`) and `relayhall project|phase set-default-verifier`
print one `Verifier profile followed: ...` line when the server answers
`warnings[]` `VERIFIER_PROFILE_FOLLOWED`: a person's Verifier change moved the
Verifier role profile's Connector to the new Verifier, or cleared it, with
model and effort kept. The full element stays in the JSON. An Agent's change
is refused, and the server's message says a person can make it (see
[authorization.md](authorization.md)).

## The local connector

`relayhall connector install | check | status | doctor | uninstall | mcp | run | collect | telemetry` is
the local connector for one harness (Claude Code, Codex, VS Code, Antigravity or Hermes).
It is not a route composition: it keeps its own token in OS custody and never
uses `--token`, `RELAYHALL_TOKEN` or the cached login (it refuses `--token`).
`install` asks for the token at a hidden prompt (`--token-stdin` reads one line
from stdin instead) and talks to the board over HTTPS only (`http` is accepted
for a board on `localhost`). Supports Windows (DPAPI + `schtasks`), macOS (login Keychain + `launchd`),
and Linux (Secret Service / fail-closed `0600` `$XDG_DATA_HOME/relayhall/connector` file +
`systemd --user` under `~/.config/systemd/user/`); unsupported platforms exit 3
before asking for anything. For Hermes (`--harness hermes`), install writes a
managed block under `mcp_servers:` in `$HERMES_HOME/config.yaml` (or
`~/.hermes/config.yaml`), installs the local connection Skill into
`$HERMES_HOME/skills`, and discovers `$HERMES_HOME/state.db` for read-only
session telemetry. `collect --once|--check` is its usage-quota collector (and
read-only session collector for Antigravity and Hermes): the harness binary
passes integrity verification first, then each account's snapshot/sessions are
read and posted. `doctor [--name NAME] [--json]` diagnoses custody, MCP config
entries, board reachability, ring/workdir policy, capability matrix readiness,
and local Hermes binary/config/database health. With a `ring.json` that enables
it, `run` is the connector's daemon: the wake receiver, catch-up, the local
policy and unattended Claude Code, Codex CLI, and Hermes CLI (`hermes chat -q`
with an isolated per-run `HERMES_HOME`) runs, each under a task-bounded Agent it
mints and revokes, with `mcp --run <folder>` as that run's proxy.
`telemetry on | off | status` controls the connector's loopback relay, served by
`run`. Claude Code exports logs. The Copilot extension in the default Windows VS Code profile can opt in to metrics with
`relayhall connector telemetry on --name <installed-name>` when policy allows.
Restart VS Code with `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta`
and check `relayhall connector telemetry status --name <installed-name>`.
Keep bearer tokens out of exporter headers. Codex export is pending.
See [connector-onboarding.md](connector-onboarding.md#the-local-connector),
[the usage-quota collector](connector-onboarding.md#the-usage-quota-collector),
[the ring](connector-onboarding.md#the-ring-wake-catch-up-and-runs) and
[telemetry export](connector-onboarding.md#telemetry-export-claude-code-and-the-loopback-relay).

### Connector reporting defaults

`GET /connectors/setup` returns the board's installation policy for the
connector. `reporting.allowed` says whether reporting may be enabled.
`reporting.defaultOn` says whether setup selects it without a user choice.
`reporting.mode` summarizes both values.

| `telemetryTier` | `reporting.mode` | `allowed` | `defaultOn` |
| --- | --- | --- | --- |
| `none` | `disabled_by_policy` | false | false |
| `presence` | `off_by_default` | true | false |
| `full` | `on_by_default` | true | true |

These fields describe setup defaults. Check `relayhall connector telemetry status`
for the local configuration. A presence signal alone does not confirm that usage
metrics are being exported.

## Pairing a computer from the CLI

`relayhall connectors pair` is the CLI form of the dashboard's agent-first
setup (Connect your agent, and My connections > Pair a computer). Sign in with
`relayhall login --account <handle>` in your own terminal, then run
`relayhall connectors pair <connector id> --harness claude-code`. The verb
makes a pairing code for that connection and prints the setup prompt to paste
into the agent's chat on the computer to pair. It never prints a token.

- **When it makes a code.** Only when "Confirm each new device" is on and the
  board serves a signed client for `--platform` (default `windows-x64`).
  Otherwise it says which one is missing and reserves nothing. If the board's
  answer says confirmation was switched off meanwhile, the code is cancelled
  and not shown.
- **What the new computer gets.** The connection's current credential scopes,
  limited to the harness set and to what you may pass on now. A scope added
  with a step-up check (`tasks:verify`) is never copied. With several live
  credentials, `--from-credential` says which one to start from. The first
  computer stays connected; the connection then has one token per computer.
- **Who approves.** You do. When the installer on that computer prints three
  words, run `relayhall connectors pairing approve <connector> <reservation>`
  in your own terminal. It runs only when standard input and standard output
  are both a terminal, prints the device name and the three words first, and
  sends the approval only after you type `yes`. It asks for no step-up. The
  setup prompt tells the agent to show you the words and never to approve the
  device itself.
- **No agent credential.** Every pairing verb refuses an `rh_` credential
  (`RELAYHALL_TOKEN` or `--token`) before anything is sent: pairing is the
  person's act, so run it where `RELAYHALL_TOKEN` is not set.
- `connectors pairing list` shows the codes and any device waiting with its
  words; `connectors pairing deny` cancels a code or turns a device away.

## Identity providers: the SCIM heartbeat

`identity-provider create|update --scim-heartbeat-interval-hours N` sets the
interval in whole hours; `none` clears it (claim-sync semantics).
`identity-provider list` renders it as `scim-heartbeat=Nh` or
`scim-heartbeat=off`. `principal remediation-queue` lists the remediation
queue (Administration, Access review), naming a directory deprovision signal and the queue's reason.


## Reports access dry-run (`PAK-R1`)

`relayhall reports access-dry-run [--json]` (aliases `relayhall report access-dry-run`,
`relayhall reports access-preview`, `relayhall reports-access-dry-run`) calls
`GET /reports/access-dry-run` to preview how `RELAYHALL_REPORTS_PROJECT_ACCESS`
changes Report read access across `reports_reader` (`Q21 ★A`), Projects,
Accounts, Connectors, and `N5` wildcard `report` grants and access profiles.
`relayhall report update <id> --project <project>` and `--clear-project` set or
clear `project_id` on `PATCH /reports/{id}` (`Q14 ★A`).


## Messaging Gateway Border (`F8`, `E944`)

- `relayhall service register <slug> --name NAME --kind gateway` registers a gateway Service.
- `relayhall audit list --gateway <any|UUID|slug>` and `relayhall audit export --gateway ...` filter audit events attributed to a Messaging Gateway.
- `relayhall gateway` manages gateway installations, room clearances, and linked chat identities:
  - `relayhall gateway installations list|bind|revoke`
  - `relayhall gateway venues list|bind|raise|narrow|revoke`
  - `relayhall gateway links list|revoke-admin`
  - `relayhall gateway me links|unlink`
  - `relayhall gateway access-check [--obo-token ...]`
  - `relayhall gateway verify-confirm ...`


### CodeMap repository step-up hand-offs (`RM-5`)

- `relayhall knowledge repos rebuild <id>` -> `POST /knowledge-repositories/{id}/rebuild` (`knowledge.repository.rebuild`)
- `relayhall knowledge repos attach <id> --target-type group|project --target-id <uuid>` -> `POST /knowledge-repositories/{id}/attachments` (`knowledge.repository.attach`)
- `relayhall knowledge repos unregister <id>` -> `POST /knowledge-repositories/{id}/unregister` (`knowledge.repository.unregister`)
