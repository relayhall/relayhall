# Background Verification Dispatch and Owner Action Center Triage

## 1. Scope and Evidence Contract

Background verification dispatches target an explicit, immutable unit of work:

- **Whole Task scope (`scopeKind = 'task'`, `scopeKey = 'task'`)**: Inspects and evaluates the Task status, completion criteria, current Subtask states, and linked Reports. Permitted actions: `inspect`, `approve`, `reject`, `escalate`.
- **Single Subtask scope (`scopeKind = 'subtask'`, `scopeKey = 'subtask:<id>'`)**: Inspects and evaluates exactly one targeted Subtask (`subtasks.id`, integer) alongside its linked Reports while capturing a read-only `parentState` snapshot (parent status, sibling states, assigned Verifier, and any active Native Review). Permitted actions: `inspect`, `approve_subtask`, `reject_subtask`, `escalate_subtask`.

### Subtask Isolation Invariant

Approving, rejecting, or escalating a single-Subtask verification dispatch mutates **only** the targeted Subtask row (`WHERE id = $1 AND task_id = $2`). Sibling Subtasks and the parent Task never complete or advance as a side effect of a Subtask verdict (`neverCompleteParent = true`, `neverCompleteSiblings = true`).

### Immutable Evidence Revision & Digest

Every dispatch binds to:
- `evidenceRevision`: `<kind>:<id>@<updatedAt>#<digestPrefix>`
- `evidenceDigest`: SHA-256 hex digest of the canonical target state, Subtask/Task fields, and linked Report content hashes.

If the target Task, Subtask, or linked Report changes between dispatch, acknowledgement, and verdict, the digest mismatch reconciles the dispatch to `stale_evidence` and moves it to `human_required` instead of accepting stale results.

---

## 2. Coexistence: Service Verifier, Native Review, and Action Center

- **Service Verifier (`tasks.verifier_principal_id`)**: Remains the sole authority allowed to claim and judge background Codex CLI verification runs. Ownership (`owner_principal_id`), intended assignment (`intended_assignee_principal_id`), explicit worker attribution, and `session_task_links` (`link_source = 'mcp_write'`) are tracked as implementers; self-review is blocked (`403 SELF_REVIEW_FORBIDDEN`) at both dispatch time and verdict time.
- **Native Review (`task_native_reviews`)**: When an active native review (`pending`, `leased`, `attested`, `uncertain`) already occupies a Task, background verify dispatch reports `nativeReviewConflict = true` and refuses duplicate execution (`409 NATIVE_REVIEW_ACTIVE`) until the native review resolves.
- **Action Center (`GET /api/notifications/actions/verify-buckets`)**: Separates open owner items into three explicit triage buckets without hiding unhandled work or dismissing items merely marked `seen`:
  - `agent_pending`: Dispatched and waiting for an eligible independent runner acknowledgement.
  - `agent_working`: Acknowledged once by the runner and actively executing (`started`).
  - `human_required`: Owner-only, security, or deployment approvals (`human_only`), missing/unready workers, reconciled conflicts (`stale_evidence`, `revoked`, `role_changed`), and escalated reviews requiring a human decision maker.

---

## 3. Runner Eligibility & Human-Only Boundaries

Before routing a dispatch to a distinct Codex CLI run (`dispatchChannel = 'codex_cli'`), `TaskVerifyDispatchService` checks live database state:
1. Active assigned Verifier principal (`status = 'active'`).
2. Strict independence from all Task implementers (`no self-review`).
3. Usable, unrevoked, unexpired credential (`principal_credentials`) and active `tasks:verify` route authorization (`AuthorizationRepository` / `AuthorizationService`) at verdict time.
4. Current published OpenAI Codex CLI profile (`harness` / `services` / `service_descriptor_versions`).
5. Available, non-held runner device (`telemetry_frames` / `last_seen_at` within freshness window and no active `usage_holds`).
6. Non-empty worker/review submission when dispatching whole-Task verification.
7. Absence of owner-only, security, secret, credential, grant, release, or deployment approval flags/keywords (`human_only` -> `human_required`, never executable by an agent runner).

---

## 4. Idempotency, Reconnects, and Anti-Shortcut Rules

- **Once-per-occurrence acknowledgement**: Uniqueness on `(task_id, scope_key, occurrence_key)`, `(task_id, request_key)`, and partial unique index `uq_tvdr_one_active_per_scope` (`WHERE state IN ('queued','acknowledged','running')`) prevent simultaneous duplicate runs. Re-acknowledging or reconnecting returns `replayed = true, alreadyAcknowledged = true` with `ackCount` fixed at `1`.
- **Reconciliation (`POST /api/tasks/:id/verify-dispatch/:dispatchId/reconcile`)**:
  - `reconnect`: Re-verifies evidence digest, Verifier assignment/independence, and credential validity; logs `reconnected` when clean or transitions to `stale_evidence`, `role_changed`, or `revoked` on drift.
  - `role_change`, `owner_intervention`, `stale_evidence`, `revoked_access`: Transitions state atomically with an append-only row in `task_verify_dispatch_events`.
  - `green_build_only`: Explicitly refused with `409 ACCEPTANCE_REQUIRES_INDEPENDENT_VERDICT`.
- **Verdicts (`POST /api/tasks/:id/verify-dispatch/:dispatchId/verdict`)**:
  - `pass`: Requires non-empty `evidenceRefs` (`report`, `task_stream`, or `test_receipt`); bare acknowledgements or `seen` flags are refused (`400 VERDICT_EVIDENCE_REQUIRED`).
  - `reject`: Requires specific `reworkFeedback` of at least 12 characters (`400 REVIEW_FEEDBACK_NOT_SPECIFIC`) and returns only the scoped target (or increments Task `attempt_count` up to `max_retries`).
  - `escalate`: Moves target to `stuck` and places the dispatch in `human_required`.
