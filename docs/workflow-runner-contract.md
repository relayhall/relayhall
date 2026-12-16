# Workflow Runner Connector Contract

External workflow engines — **Semaphore UI**, **Ansible**, **Temporal**, **n8n**, **Windmill**, and internal automation hosts — integrate with RelayHall as **Tier C Connectors**. RelayHall never embeds vendor workflow engines, stores external playbook secrets, or pushes execution authority inside notifications. Instead, the board dispatches signed, identifier-only doorbells (`plane: "work"`), and the runner pulls Task state, mints a Task-bound Agent credential when needed, executes the declared `unitRef`, streams progress, and hands completed output into `review`.

A worked reference implementation using only the Python standard library lives in [`examples/semaphore-runner/`](../examples/semaphore-runner/README.md).

---

## Architecture and Security Invariants

1. **Authority travels in the pull, never in the push.** Work webhooks carry `task.ready` cursors and UUIDs only. No bearer tokens, Task titles, parameters, or secrets appear in webhook bodies.
2. **Signed bytes and single-source endpoint.** Every outbound work webhook is `POST`ed to `services.delivery_endpoint` (set only through owner-plane configuration, never `services:write`) and signed with `X-RelayHall-Signature: sha256=<hmac_sha256_hex>` over the exact UTF-8 payload bytes.
3. **The doorbell is a hint; the feed is the truth.** Deliveries are at-least-once in cursor order. Runners verify HMAC signatures in constant time, deduplicate on `cursor`, and reconcile missed events (or operate without inbound webhooks in `poll` mode) by querying `GET /api/events?cursor=<saved_cursor>`.
4. **Pinned descriptor contract.** Runners declare executable units (`units[]`) and `secretReference` *names* in a versioned capability descriptor. Tasks and Blueprints reference `unitRef` + `unitInputs` against that pinned `descriptorVersion`; secret values are resolved solely inside the runner's local environment or secret manager.
5. **Independent verification.** Worker Connectors never transition a governed Task directly to `completed`; finishing a run submits a linked Report and moves the Task to `review` via `POST /api/tasks/{id}/finish` so an independent Verifier evaluates the result.

---

## End-to-End Lifecycle

```text
1. Register Service (kind: "connector") + Publish Descriptor (units + secretReference names)
2. Owner configures deliveryMode ("webhook" | "poll") via PATCH /api/services/{id}/owner-plane
   │
   ▼  Task assigned to Connector -> armed -> dependencies done -> task.ready
3. RelayHall sends signed ID-only POST (or runner polls GET /api/events?cursor=...)
4. Runner verifies HMAC-SHA256 & pulls GET /api/tasks/{id}
5. Runner optionally mints Task-bound Agent (POST /api/delegation/agent-mints)
6. Runner claims Task: POST /api/tasks/{id}/claim { expectedAssignmentEpoch }
7. Runner invokes engine unit (e.g. Semaphore template / Temporal workflow / n8n webhook)
8. Runner streams bounded progress: POST /api/tasks/{id}/stream (handover.note)
   ├─ Success ──> POST /api/reports (or inline report) + POST /api/tasks/{id}/finish -> review
   └─ Failure / Cancel ──> stream failure note + PATCH status:"stuck" (or POST /api/tasks/{id}/release)
```

---

## 1. Registering a Workflow Connector and Publishing Units

Create the Service (`kind: "connector"`) and declare runnable `units[]` in its capability descriptor (`POST /api/services` or `PUT /api/services/{id}/descriptor`, requiring `services:write`; see [services.md](services.md) and [descriptor-convention.md](descriptor-convention.md)):

```json
{
  "slug": "semaphore-runner",
  "name": "Semaphore Workflow Runner",
  "kind": "connector",
  "telemetryTier": "none",
  "descriptor": {
    "options": [
      {
        "key": "dryRun",
        "type": "boolean",
        "label": "Dry run",
        "default": false
      }
    ],
    "units": [
      {
        "unitRef": "deploy-service",
        "kind": "workflow",
        "title": "Deploy service playbook",
        "roles": ["implementer"],
        "inputs": [
          { "key": "templateId", "type": "number", "required": true },
          { "key": "environment", "type": "enum", "required": true, "values": [{ "value": "staging" }, { "value": "production" }] },
          { "key": "gitRef", "type": "string", "required": true },
          { "key": "deploySecret", "type": "secretReference", "allowedReferences": ["semaphore-api-token", "deploy-ssh-key"] }
        ]
      }
    ]
  }
}
```

Rules enforced at publish and assignment time:

- `unitRef` matches `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`.
- `kind` is one of `template`, `workflow`, `flow`, `graph`, or `agent`.
- `roles` restricts which Task roles may select the unit (`["implementer"]` by default; `shepherd` and `verifier` may be included if applicable).
- `secretReference` inputs list only *reference names* in `allowedReferences`. The board never sees or stores credential bytes.
- Changing units or inputs publishes a new immutable `descriptorVersion`; existing Tasks keep their pinned `executionDescriptorVersion`.

---

## 2. Work Delivery (`webhook` and `poll` Modes)

An administrator (`root` scope) configures delivery on the Connector's owner plane (`PATCH /api/services/{id}/owner-plane`):

```json
{
  "deliveryMode": "webhook",
  "deliveryEndpoint": "https://runner.example.com/relayhall/webhook",
  "deliverySecret": "<random-hmac-secret>"
}
```

### Signed Work Webhook Format

RelayHall `POST`s JSON over HTTPS (HTTP is allowed only in non-production test environments) with these exact headers:

| Header | Meaning |
|---|---|
| `Content-Type` | `application/json` |
| `X-RelayHall-Plane` | `work` (per-assignee go signal) or `observation` (subscriptions) |
| `X-RelayHall-Channel-Id` | Connector `services.id` (`plane: "work"`) or subscription UUID |
| `X-RelayHall-Cursor` | Highest feed `cursor` in the batch (decimal integer string) |
| `X-RelayHall-Signature` | `sha256=` + lowercase hex HMAC-SHA256 of the raw request body bytes |

Payload shape (`WebhookService.buildPayload`):

```json
{
  "plane": "work",
  "channelId": "<connector-service-uuid>",
  "deliveredAt": "2026-12-13T18:00:00.000Z",
  "cursor": "1042",
  "events": [
    {
      "cursor": "1042",
      "name": "task.ready",
      "objectType": "task",
      "objectId": "<task-uuid>",
      "occurredAt": "2026-12-13T17:59:59.100Z"
    }
  ]
}
```

Receiver requirements:

1. Read the raw request bytes before JSON parsing and verify `X-RelayHall-Signature` with constant-time comparison (`hmac.compare_digest`). Reject unsigned or mismatched requests with `401`.
2. Require `plane === "work"` before treating an event as runnable work (observation subscriptions must never drive claims).
3. Return `2xx` only after enqueueing the work or recording the cursor, and deduplicate by `cursor` because delivery is at-least-once.

### Poll Reconciliation and `poll` Mode

Runners in `deliveryMode: "poll"` (and `webhook` runners reconciling missed doorbells) pull the authoritative cursor feed:

```http
GET /api/events?cursor=<last_cursor>&limit=200
Authorization: Bearer <connector_token>
```

The response returns `{ "success": true, "events": [...], "nextCursor": "1042" }`. Filter for `name === "task.ready"` and `objectType === "task"`, then verify current Task ownership by fetching `GET /api/tasks/{objectId}`. Do not reset `cursor` to `"0"` on transient errors; persist the monotonically increasing `cursor` checkpoint after processing each batch.

Connector runtimes that want push latency without an inbound HTTP port can also open `wss://<board>/api/events/ws?cursor=<saved_cursor>&wake=1` (`tasks:read` scope, Bearer header; see [connector-notifications.md](connector-notifications.md)).

---

## 3. Authoritative Read and Assignment Check

Upon receiving `task.ready` for `taskId`, pull the authoritative Task snapshot:

```http
GET /api/tasks/{taskId}
Authorization: Bearer <connector_token>
```

Before starting work, verify:

- `task.status === "todo"` and `task.autoStart === true` (armed) and `task.blocked === false`.
- `task.executionServiceId` matches this Connector's `serviceId`.
- `task.executionNeedsAdjustment !== true` (descriptor choices are still live).
- `task.executionProfile.unitRef` and `task.executionProfile.unitInputs` resolve to a supported unit in this runner.
- Capture `expectedAssignmentEpoch = task.lifecycleAccess?.claim?.expectedAssignmentEpoch` (decimal string) for compare-and-set claiming.

---

## 4. Claiming, Task-Bound Agent Minting, and Leases

### Claiming the Task

Published Connectors can claim their assigned Task via `POST /api/tasks/{id}/claim` without holding a separate Account-level `tasks:write` grant on the Project (see [assigned-connector-claim.md](assigned-connector-claim.md)):

```http
POST /api/tasks/{taskId}/claim
Authorization: Bearer <connector_token>
Content-Type: application/json

{ "expectedAssignmentEpoch": "1" }
```

- `200 OK` returns `claim.outcome` (`"claimed"` or idempotent `"already_assignee"` for retry).
- `409` indicates another runner already claimed (`TASK_ALREADY_ASSIGNED`), assignment changed (`TASK_ASSIGNMENT_EPOCH_MISMATCH`), dependencies are incomplete (`TASK_DEPENDENCY_BLOCKED`), Task is parked (`TASK_NOT_ARMED`), or claimant equals Verifier (`CLAIMANT_VERIFIER_CONFLICT`). Do not run the workflow engine on `409`.

### Task-Bound Agent Mint (Sub-Worker Isolation)

For per-run least privilege and audit attribution, a Connector can mint an ephemeral Task-bound Agent credential via `POST /api/delegation/agent-mints`:

```http
POST /api/delegation/agent-mints
Authorization: Bearer <connector_token>
Content-Type: application/json
Idempotency-Key: mint-<taskId>-<cursor>

{
  "targetTaskId": "<taskId>",
  "via": "warrant",
  "role": "implementer",
  "requestedScopes": ["tasks:read", "tasks:write", "reports:write"],
  "label": "semaphore-run-1042"
}
```

- **Warrant path (`201 Created`)**: When the Connector holds a live covering Warrant (explicit `warrantId` or auto-selected via `"warrant"`), the response immediately carries the one-time Agent token in **`pack.secretOnce`** (`pack.onboarding.credential.secretOnce`) and the compiled **Brief** (`pack.onboarding.brief`).
- **Approval path (`202 Accepted`)**: If `via` is `"approval"` (or omitted with no covering Warrant), the response returns `approval.id`; once approved by an Account, the same Connector credential collects the one-time pack via `POST /api/delegation/agent-mints/{approvalId}/collect` (returning the same `pack.secretOnce` / `pack.onboarding.credential.secretOnce` shape).
- **Single-hop rule**: Agent-layer credentials cannot mint child Agents (`422 AGENT_PLANE_REFUSED`). Always keep the Connector credential for `/delegation/agent-mints`.
- **Claimant parity (`finish` / `stuck` / `release`)**: `POST /api/tasks/{id}/finish` (`403 TASK_ROLE_REQUIRED`) and `PATCH /api/tasks/{id}` `{ "status": "stuck" }` require `actor.principalId === task.claimant_principal_id`. Keep `claim`, `finish`, `release`, and `stuck` on the **same claimant principal**: either keep the Connector as claimant (assigned-connector claim with `expectedAssignmentEpoch`, reserving any minted Agent token for reads, stream notes, and Reports), **or** mint the `implementer` Agent *before* calling `POST /api/tasks/{id}/claim` (`{}`) when a covering Warrant grants the Agent `tasks:write`.

If your Connector executes directly under its own published Connector credential (with `tasks:write` / `reports:write` as granted), you can run stream, Report creation, and finish directly after `POST /api/tasks/{id}/claim`; minting a Task-bound Agent remains the preferred pattern when isolating multi-job workers.

### Leases vs Assignment Claims

RelayHall currently exposes orchestration leases (`POST /api/tasks/orchestration/{id}/claim`, `.../lease/{leaseId}/heartbeat`, and `.../lease/{leaseId}/release`) specifically for legacy `"hermes"` and `"openclaw"` lease callers (`backend/src/routes/tasks.ts`). General Tier-C workflow Connectors (Semaphore, Ansible, Temporal, n8n, Windmill) claim Tasks via **`POST /api/tasks/{id}/claim`** and release via **`POST /api/tasks/{id}/release`**.

When an orchestration lease IS held by a Task-bound Agent, `POST /api/tasks/orchestration/{id}/lease/{leaseId}/heartbeat` explicitly re-extends the bound Agent credential's `expires_at` (within active Warrant and non-terminal Task bounds); `POST /api/telemetry/frames` heartbeats record presence only and never extend leases or credentials.

---

## 5. Streaming Progress, Filing Reports, and Finishing into Review

### Stream Bounded Progress Notes

As workflow steps execute, append concise, secret-free updates using `Idempotency-Key`:

```http
POST /api/tasks/{taskId}/stream
Authorization: Bearer <agent_or_connector_token>
Content-Type: application/json
Idempotency-Key: stream-<taskId>-step-1

{
  "eventType": "handover.note",
  "provenance": "authored",
  "content": "Semaphore template #42 task #9182 finished cleanly (exit 0)."
}
```

Entries over the stream size limit auto-promote to a Report (or quarantine if unpromotable), so keep stream notes concise and put structured build logs, diffs, or deployment summaries in a Report.

### File a Report and Finish Atomically

Every governed Task requires a linked Report before entering `review`. Either:

- Create a Report explicitly with `POST /api/reports` (`{ title, content, summary, tags, project_id, task_ids: [taskId] }`) and pass `reportId` to `POST /api/tasks/{taskId}/finish`, **or**
- Pass an inline `report` directly to `POST /api/tasks/{taskId}/finish` (which atomically creates and links the Report, appends `handover.finish`, and transitions the Task `in-progress -> review` — or `completed` when `verification` is `none`):

```http
POST /api/tasks/{taskId}/finish
Authorization: Bearer <claimant_token>
Content-Type: application/json

{
  "handover": "Deployed build sha256:abc123 to staging; all smoke probes green.",
  "report": {
    "title": "Semaphore deploy-service run #9182",
    "summary": "Staging deployment completed and verified via HTTP probe.",
    "content": "## Result\n\n- Semaphore task: `9182`\n- Environment: `staging`\n- Outcome: succeeded"
  }
}
```

Always check Task status before calling `finish`: if a human cancelled or updated the Task to `stuck`, `completed`, or `archived` while the external workflow ran, `finish` refuses (`409`); log an outcome note or cleanly drop the local job without retrying blindly.

---

## 6. Failure and Cancellation Handling

### Workflow Failure

1. Append a concise, redacted failure diagnostic to `POST /api/tasks/{taskId}/stream` (`eventType: "handover.note"`).
2. Decide between **halt for intervention** vs **yield assignment**:
   - **Deterministic or configuration failure** (invalid inventory, failed playbook assertion, missing local secret reference): transition the Task to **`stuck`** (`PATCH /api/tasks/{taskId}` with `{ "status": "stuck" }`) so an operator or Shepherd sees the failure in the Stuck column rather than looping indefinitely.
   - **Transient runner outage / graceful shutdown before finishing**: release ownership via `POST /api/tasks/{taskId}/release` while leaving the Task uncompleted so the Shepherd or operator can re-assign or retry.
3. Never create a fake completion Report or attempt to call verifier verdict endpoints from the worker identity (`CLAIMANT_VERIFIER_CONFLICT` refuses self-review).

### Downstream Cancellation

If the Task moves to `stuck`, `completed`, or `archived` externally while your workflow engine still holds an active job (detected via `observation` webhooks, feed polling, or pre-finish `GET /api/tasks/{taskId}` check):

1. Issue an idempotent stop/cancel call against the local engine (for Semaphore UI, `POST /api/project/{projectId}/tasks/{semaphoreTaskId}/stop`; for Temporal, workflow cancel/terminate).
2. Record `"Run cancelled after external Task status change"` on `/api/tasks/{taskId}/stream` if the Task is not terminal/archived.
3. Never call `finish` after cancellation.

---

## 7. Delegating from a Blueprint (`rh.blueprint/1.2`)

Blueprints bind workflow runner units cleanly without hardcoding secrets or installation URLs. Each delegated Task names `service` (Connector slug), `unitRef`, and `unitInputs` — see [examples/semaphore-runner/blueprint-sample.json](../examples/semaphore-runner/blueprint-sample.json) and [blueprints/README.md](blueprints/README.md). Blueprint `{{parameter}}` substitution is permitted **only** on inputs declared with `type: "string"` (`validateBlueprintUnitAndInputs` refuses parameter substitution on `enum`, `boolean`, `number`, and `secretReference` inputs, which must use fixed literal values):

```json
"defaults": {
  "executionProfile": {
    "service": "semaphore-runner",
    "unitRef": "deploy-service",
    "unitInputs": {
      "templateId": 42,
      "environment": "staging",
      "gitRef": "{{git_ref}}",
      "deploySecret": "semaphore-api-token"
    }
  }
}
```

Because `secretReference` values resolve by reference name on the runner host, the portable Blueprint carries zero secrets and passes `POST /api/blueprints/validate` cleanly across deployments.
