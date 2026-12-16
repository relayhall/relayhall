# Reference Workflow Runner (`semaphore-runner`)

This directory contains a dependency-free (Python 3 stdlib only) reference implementation of the [RelayHall Workflow Runner Connector Contract](../../docs/workflow-runner-contract.md), demonstrated with **Semaphore UI** (`Ansible`) plus adaptation notes for **n8n** and **Windmill**.

## Files

- [`relayhall_semaphore_runner.py`](relayhall_semaphore_runner.py) — Single-file Python Connector implementing:
  - Service + `units[]` descriptor registration
  - Constant-time `X-RelayHall-Signature` HMAC-SHA256 webhook verification (`plane: "work"`)
  - Monotonic cursor deduplication & `GET /api/events?cursor=...` poll reconciliation
  - Task pull + `expectedAssignmentEpoch` extraction + `POST /api/tasks/{id}/claim`
  - Optional Task-bound Agent mint (`POST /api/delegation/agent-mints`, Warrant or Approval)
  - Semaphore task launch, status polling, bounded stream notes, Report filing (`POST /api/reports`), atomic `POST /api/tasks/{id}/finish`, failure (`status: "stuck"`), and downstream cancellation (`/stop`)
- [`blueprint-sample.json`](blueprint-sample.json) — Valid `rh.blueprint/1.2` Blueprint delegating a deployment step to `semaphore-runner`'s `deploy-service` unit without embedding secrets.
- [`rehearse_invoker_groups.py`](rehearse_invoker_groups.py) — Reproducible group-refusal & invoker-identity rehearsal script (`--mode local` Ed25519 harness and `--mode live` against a RelayHall board).
- [`test_runner.py`](test_runner.py) — Mock-HTTP end-to-end `unittest` suite exercising the full lifecycle, failure, cancellation, claim conflict, webhook security, and Ed25519 JWKS group-allowlist gate.

## Invoker Identity & Group Allowlist Enforcement

Set `RELAYHALL_ALLOWED_GROUP_IDS` (comma-separated Group UUIDs) or pass `--allowed-group-id <uuid>` to require a Core-signed `rh-invoker-assertion+jwt` pull statement (`POST /api/tasks/{id}/invoker-assertion`) verified offline against `GET /.well-known/relayhall-assertion-jwks` before claiming or launching Semaphore:

- Webhook payloads and Task descriptions are **never** trusted for caller identity or groups.
- Callers outside the allowed Group(s) are refused with zero leak of allowed/undisclosed Group IDs or existence.
- Pass `--introspect-invoker` (`RELAYHALL_INTROSPECT_INVOKER=1`) to re-check `POST /api/assertions/invoker/introspect` right before engine launch so mid-flight group removal or invoker disabling fails closed immediately.

Run the reproducible rehearsal drill:

```bash
python3 examples/semaphore-runner/rehearse_invoker_groups.py --mode local
```

## Quickstart

### 1. Register the Connector and its descriptor

```bash
export RELAYHALL_URL="https://relayhall.example.com"
export RELAYHALL_CONNECTOR_TOKEN="rh_connector_token"

python3 relayhall_semaphore_runner.py register --dry-run
python3 relayhall_semaphore_runner.py register
```

Record the returned Service UUID (`service.id`).

### 2. Configure owner-plane delivery (`root` session)

Ask a deployment administrator to set webhook or poll mode on the registered Connector:

```bash
curl -X PATCH "$RELAYHALL_URL/api/services/$RELAYHALL_SERVICE_ID/owner-plane" \
  -H "Content-Type: application/json" \
  -d '{
    "deliveryMode": "webhook",
    "deliveryEndpoint": "https://runner.example.com/relayhall/webhook",
    "deliverySecret": "whsec_replace_with_random_hex"
  }'
```

### 3. Run the runner

```bash
export RELAYHALL_SERVICE_ID="<connector-service-uuid>"
export RELAYHALL_WEBHOOK_SECRET="whsec_replace_with_random_hex"
export SEMAPHORE_URL="https://semaphore.example.com"
export SEMAPHORE_PROJECT_ID="1"
export RELAYHALL_SECRET_SEMAPHORE_API_TOKEN="sem_api_token"

# Webhook listener + 30s authoritative feed reconciliation loop:
python3 relayhall_semaphore_runner.py run --listen 127.0.0.1:8787
```

For outbound-only environments, set `"deliveryMode": "poll"` on the Connector and run with `--listen ""`.

### 4. Run the verification tests

```bash
python3 -m unittest discover -s examples/semaphore-runner -p "test_*.py" -v
```

---

## Adapting for n8n and Windmill

Because RelayHall enforces the exact same HTTP contract regardless of workflow engine, other Tier-C tools adapt the same flow cleanly:

### n8n Recipe

1. **Webhook trigger node**: Receive `POST` from RelayHall; use a Code node to verify `X-RelayHall-Signature` (`crypto.createHmac('sha256', secret).update(rawBody).digest('hex')` with `crypto.timingSafeEqual`) and check `$json.plane === "work"`. Also schedule a Cron node calling `GET /api/events?cursor=...` to catch missed doorbells.
2. **Pull & Claim HTTP Request nodes**:
   - `GET {{$env.RELAYHALL_URL}}/api/tasks/{{$json.objectId}}`
   - `POST {{$env.RELAYHALL_URL}}/api/tasks/{{$json.objectId}}/claim` with `expectedAssignmentEpoch`
3. **Optional Mint**: `POST /api/delegation/agent-mints` (`via: "warrant"`) and pass `pack.onboarding.bearer` into subsequent HTTP nodes.
4. **Execute n8n sub-workflow / HTTP steps**, streaming progress to `POST /api/tasks/{{id}}/stream`.
5. **Complete or Fail**: Call `POST /api/tasks/{{id}}/finish` with `{ "handover": "...", "report": { "title": "...", "content": "..." } }` on success, or `PATCH /api/tasks/{{id}}` `{ "status": "stuck" }` on unrecoverable failure.

### Windmill Recipe

1. Declare Windmill flow paths (`f/deploy/service`) as `unitRef` entries in the Connector descriptor.
2. Expose a Windmill webhook route (or Python script using `wmill`) that verifies `X-RelayHall-Signature`, runs `RelayHallClient.claim_task(...)`, triggers the target Windmill job via `POST /api/w/{workspace}/jobs/run/f/{unitRef}`, streams progress notes via `RelayHallClient.stream_note(...)`, and finishes into `review` via `RelayHallClient.create_report(...)` + `RelayHallClient.finish_task(...)`.
