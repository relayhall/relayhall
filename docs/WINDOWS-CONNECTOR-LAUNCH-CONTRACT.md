# Windows Connector Event Authentication, Provider Capability Matrix & Safe Launch Contract

## 1. Event Delivery Channels: Webhook Receiver vs. Outbound Wake + Catch-Up

| Property | Authenticated Device Webhook (`relayhall_connector_webhook.py`) | Outbound Wake WebSocket (`relayhall_connector_ws.py`) | Catch-Up Reconcile (`relayhall_connector_ring.py`) |
| --- | --- | --- | --- |
| Transport | Local loopback HTTP (`127.0.0.1` only) receiving signed board/bridge work deliveries | Outbound TLS `wss://<board>/api/events/ws?wake=2|3` with connector bearer header | Periodic & reconnect `GET /notifications/actions`, `GET /tasks?status=todo&unassigned=true`, `GET /events?cursor=` |
| Mutual authentication | HMAC-SHA256 `X-RelayHall-Signature: sha256=<hex>` over raw body + target `channelId`/`serviceId`/`principalId`/`deviceKeySha256` match + custody secret | TLS server validation (HTTPS off loopback), connector bearer token, server `wake.status` + `GET /principals/me` principal match | TLS + connector bearer token + `GET /principals/me` |
| Event semantics | **Hint only**: IDs (`cursor`, `objectId`, `name`); rejects `observation` plane & `approval.*` | **Hint only**: `wake` frame carries `wakeId`, `taskId`, `kind`, `cursor`, `attempt` | Cursor-ordered truth pull; starts at feed head on first install |
| Duplicate & replay defense | `MAX_WEBHOOK_AGE_SECONDS = 300`, future skew <= 60s, persisted `seenDeliveries` (`deliveryId`/cursor/digest) & `completedOccurrences` | Persisted `seenWakes` (`wakeId`), cursor monotonicity, `completedOccurrences` across restarts | Persisted `cursor`, `shepherdOccurrences`, `completedOccurrences`, and `attempted` markers |
| Interrupted connections | Returns `401`/`403` on untrusted callers; retries deduplicated cleanly without launching a second run | Exponential backoff reconnect (`<= 60s`); immediate catch-up reconcile on reconnect without double-starting active/done items | Recovers orphaned run folders and revokes leftover agent credentials (`_recover_leftovers`) before accepting new work |

Every hint from any channel enters `Ring.decide_and_act`, which re-reads live:
1. **Current audience & authorization** (`GET /principals/me`, token/Warrant expiry)
2. **Role & profile freshness** (`implement` / `verify` / `shepherd`, non-drifted `roleProfiles`, `verifierUsability`)
3. **Task & pending action** (`GET /tasks/<id>`, `GET /notifications/actions`, deliberate park `autoStart === false` respected)
4. **Device identity** (stable local `deviceKeySha256` & optional `deviceId`; fails closed on `DEVICE_OFFLINE`, `DEVICE_MISMATCH`, `DEVICE_UNCONFIRMED`, `DEVICE_STALE`, `DEVICE_CONFLICTING`, `DEVICE_LOST`, `DEVICE_REVOKED`, never failing over by hostname or label)
5. **Approved working folder** (canonical real path under configured `workdirs`, no symlinks/reparse points)

## 2. Verified Provider Capability Matrix (`rh.connector-adapter/1`)

| Provider | Unattended Start | Notification Only | Manual Open | Telemetry Mode | Supported Roles | Isolation Contract |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code (`claude-code`) | `qualified` | `true` | `true` | `supported` | `implement`, `verify`, `shepherd` | Fresh `claude -p --strict-mcp-config`, closed stdin, per-run DPAPI credential, publisher trust verified (`Anthropic, PBC`) |
| OpenAI Codex CLI (`codex`) | `qualified` | `true` | `true` | `unsupported` (OTLP pending S-C2; ring run envelopes supported) | `implement`, `verify` | Fresh `codex exec --json --ignore-user-config`, closed stdin, Microsoft Store `OpenAI.Codex` trust + isolation probe |
| Antigravity (`antigravity`) | `unsupported` | `true` | `true` | `transcript-collector` | `notify`, `manual_open` | Interactive/manual handoff & notifications only; unattended launch refused (`ADAPTER_MANUAL_ONLY`); never injects prompts into an open conversation |
| DeepSeek (`deepseek`) | `unsupported` | `true` | `false` | `unsupported` | `notify` | Registration distinct from launch capability; unattended launch refused (`ADAPTER_UNSUPPORTED`) until qualified |
| Newly registered / custom | `unsupported` (default) | `true` | `false` | `unsupported` | `notify` | Fails closed (`ADAPTER_UNSUPPORTED`) unless a signed/declared `rh.connector-adapter/1` proves trust, MCP isolation, cleanup, cancellation, and no interactive injection |

## 3. Role Custody, Telemetry Separation & Isolated Pilot Lifecycle

- **Fresh bounded run vs. interactive conversation**: every launch runs in a new `0700` `rh-run-*` folder with closed `stdin`, a single-use scoped Agent credential (`IMPLEMENT_SCOPES` / `VERIFY_SCOPES` / `SHEPHERD_SCOPES`), stripped `OTEL_*` / `CLAUDE_CODE_ENABLE_TELEMETRY` env vars, and zero interaction with open desktop windows or PIDs.
- **Separate lifecycle & usage reporting**: `acknowledged`, `refused`, `started`, `progress`, `outcome`, and bounded usage (`rh.ai.telemetry/1.2`, IDs and counts only — zero prompt/reply/private content) carry `channel`, `deviceKeySha256`, `provider`, `taskId`, `runId`, and `sessionId`, kept separate from routine `relayhall_connector_collector` / `relayhall_connector_relay` OTLP metrics.
- **Lifecycle controls & distribution trust**:
  - `relayhall connector matrix` prints the honest capability & live readiness matrix.
  - `relayhall connector enable` / `relayhall connector disable` toggle unattended ring execution cleanly without deleting OS custody or sign-in state.
  - `relayhall connector rollback` atomically switches `<board_id>/current` back to the prior verified app layer after re-verifying every manifest SHA-256 hash.
  - `relayhall connector trust-check` inspects served-set Ed25519 signatures, publisher key configuration (`PUBLISHER_KEY_UNCONFIGURED` reported honestly when unprovisioned), archive SHA-256, and platform availability before any install or update.
