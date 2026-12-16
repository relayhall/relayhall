# Shepherd Bounded Recovery and Human Escalation Queue

Task `1083e8af-840a-409e-a516-f588ab1d36af` implements bounded, authorized Shepherd recovery (up to 3 safe attempts per episode before human escalation) on top of the Task review controls introduced in migration `245` (`task_stuck_escalations` and `task_review_limit_extensions`).

## 1. Work Condition Separation & Preflight Gates

Before any Shepherd intervention runs, `TaskShepherdRecoveryService.inspect` reads live database state and classifies the Task into one mutually exclusive condition:

| Condition | Meaning | Shepherd Automated Recovery |
| :--- | :--- | :--- |
| `active_session` | Active execution lease (`status = 'active'` and `expires_at > NOW()`) or telemetry session activity within `TELEMETRY_STALE_MS` (9 min). | **Forbidden (`409 ACTIVE_SESSION_PROTECTED`)** — never hijack or take over live sessions. |
| `permission_refusal` | Recent `task.refusal` or refusal code (`POLICY_REFUSED`, `PERMISSION_DENIED`, `CONNECTOR_NOT_SELECTABLE`). | **Forbidden (`409 REFUSAL_NOT_RETRIED`)** — never retry refusals or bypass permission gates. |
| `human_decision_pending` | Unresolved row in `task_stuck_escalations` (`resolved_at IS NULL`). | **Forbidden (`409 HUMAN_DECISION_PENDING`)** — waits for responsible human response/resume. |
| `dependency_blocked` | Incomplete dependency rows in `task_dependencies` (`status <> 'completed'`). | **Forbidden (`409 DEPENDENCY_BLOCKED`)**. |
| `deliberate_park` | `status = 'todo'` with `auto_start = FALSE`, or explicit hold/park blocker text. | **Forbidden (`409 DELIBERATE_PARK_PROTECTED`)** — never resume deliberate parks. |
| `true_stuck` | `tasks.status = 'stuck'` with no open blocker escalation or active refusal/park. | **Eligible** (subject to authority and attempt limit). |
| `inactivity_in_progress` | `tasks.status = 'in-progress'` with `possibly_stalled_at`, expired lease, `task.stuck` episode, or >= 30 min staleness. | **Eligible** (`diagnostic_nudge`, `factual_answer`, `precision_question`, `early_escalation`). |
| `stalled_dispatch` | `tasks.status = 'todo'` with `auto_start = TRUE` and unclaimed (`owner_principal_id IS NULL`) or stalled signal. | **Eligible** (only condition eligible for `unclaimed_todo_rearm`). |
| `terminal_or_review` / `healthy` | `completed` / `review` or active non-stale `in-progress`. | **Not eligible (`409 RECOVERY_NOT_ELIGIBLE`)**. |

## 2. Narrowest Authority & Role Separation

- **Scopes**: Inspecting recovery uses `GET /api/tasks/:id/shepherd-recovery` (`tasks:read`). Acknowledging (`POST .../ack`) and executing bounded recovery (`POST .../attempts`) use `tasks:shepherd` via `taskRoleActShapes.ts` (`SHEPHERD_POST_PATH`) and `sharedAuthorization.ts` (`action = 'shepherd'`), without requiring `tasks:write` or widening `MINTABLE_SCOPES`. Held Connectors remain blocked by `connectorHoldClassifier.ts`.
- **Claude Code Standing**: Non-human automated attempts require caller = `tasks.shepherd_principal_id` (`status = 'active'`) with verified Claude Code evidence (`principals.harness`, `principals.metadata`, or linked `session_task_links` product `claude-code` / `otlp.claude-code`). Other harnesses are refused (`403 CLAUDE_CODE_SHEPHERD_REQUIRED`).
- **Role Preservation**: Callers matching `owner_principal_id` (Worker) or `verifier_principal_id` (independent Verifier) are refused (`403 SHEPHERD_ROLE_CONFLICT`).
- **Unattended Re-arm Scope**: `unclaimed_todo_rearm` is strictly limited to `status = 'todo' && owner_principal_id IS NULL && auto_start = TRUE` (`409 UNCLAIMED_TODO_REARM_ONLY`).
- **Evidence Guard**: `factual_answer` rejects empty or unlinked references (`400 VERIFIED_EVIDENCE_REQUIRED` / `409 EVIDENCE_NOT_FOUND`).

## 3. Counter Separation, Non-Counting Operations & Reset Rule

| Counter | Storage | Consumed By | Reset Rule |
| :--- | :--- | :--- | :--- |
| **Shepherd recovery attempts** | `task_shepherd_recovery_episodes.attempts_used` (0..3) & `task_shepherd_recovery_attempts.attempt_no` (1..3) | `POST /api/tasks/:id/shepherd-recovery/attempts` | Closes into `recovered` ONLY via verified progress (`POST .../progress`, successful `'recovered'` attempt, or authorized human `POST /resume`). Next stall opens a new episode at `0/3`. |
| **Review attempts** | `tasks.attempt_count` / `tasks.max_retries` | Confirmed independent Verifier returns (`chargeVerifierReturn`) | Bounded human extensions (`POST /review-limit/extensions`); never charged by Shepherd recovery or implementer Stuck. |
| **Execution run retries** | `tasks.run_attempt_count` / `tasks.max_run_retries` | Dispatched runner execution retries (`rearmTask`) | Separate execution budget; untouched by Shepherd recovery polls/acks or implementer Stuck. |

**Non-counting operations**: `GET /shepherd-recovery` polls, `POST /shepherd-recovery/ack`, cooldown rejections (`409 RECOVERY_COOLDOWN_ACTIVE`), duplicate `requestKey` / `notificationKey` replays, and direct implementer `POST /stuck-escalations` never consume a Shepherd recovery attempt. Database constraints (`CHECK (attempt_no BETWEEN 1 AND 3)`, `UNIQUE (episode_id, attempt_no)`, `UNIQUE (task_id, request_key)`, and partial `UNIQUE (episode_id, notification_key)`) enforce single-winner idempotency across process restarts and concurrent requests.

## 4. Human Queue Escalation & Direct Implementer Blockers

- **Exhaustion & Early Escalation**: Attempting a 3rd `no_progress` check, a missing-decision `precision_question` (or `early_escalation`) atomically sets `tasks.status = 'stuck'`, creates a `task_stuck_escalations` record (`shepherd_recovery_exhausted` or `shepherd_early_escalation`), marks the recovery episode `escalated`, and emits `feed_events` (`name = 'task.stuck'`, `payload.status = 'stuck'`).
- **Seen Non-Suppression**: `NotificationActionsService.stuck()` retains active `stuck` items regardless of prior `seen` marks (`seen` only tracks `notification_action_seen`), routes tasks with unresolved escalations to the responsible human (Account owner -> Project owner -> Project admin/manager -> Human admin/operator) rather than back to the Shepherd, and advances `since` on escalation so previously seen inactivity notices surface again as unseen (`seen: false`).
- **Direct Implementer Blockers & Pre-Resume Verification**: `POST /api/tasks/:id/stuck-escalations` accepts `blockerCategory` (`decision_needed`, `access_missing`, `device_offline`, `external_blocker`), `requiredAuthorityHint`, and `targetServiceId` without consuming any retries. Humans may record `supportGuidance` and `grantReference` on response; `POST /api/tasks/:id/resume` checks `connectorSelectabilityService.assertTaskSelectionsValid` and verifies access grants or target device availability (`services.status = 'published'` and live telemetry or explicit `confirmAvailability`) before returning the Task to `todo`.
