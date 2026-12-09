# Messaging Gateway Core/Plugin Border (`F8`, `E944`)

RelayHall Core separates untrusted external chat transports from board authority
with a stateless two-link on-behalf-of (`gateway_obo`) border. External
chat-platform plugins run outside Core and speak only standard Core HTTPS/MCP
and WebSocket endpoints.

## Architectural Perimeters (`GQ1-GQ5 Option A`)

1. **Gateway Service Identity (`services.kind = 'gateway'`).**
   - A `gateway` Service pairs with a `gateway-<slug>` Service principal whose
     `rh_` credential may call ONLY gateway control endpoints
     (`POST /gateway/verify`, `POST /gateway/verifications/confirm`,
     `GET /gateway/verifications/:id/status`, `POST /gateway/access-check`,
     `POST /gateway/execute`, `POST /oauth/token`).
   - Any other board route called with a gateway `rh_` credential is refused
     with `403 GATEWAY_OBO_CREDENTIAL_REQUIRED`.
   - `gateway` Services can never be appointed Main (`owner_control_account_id`
     stays `NULL`; SQL triggers and `AuthorityEditExecutor` enforce
     `409 GATEWAY_CANNOT_BE_MAIN`).

2. **Two-Sided Anti-Phishing Identity Verification.**
   - Unlinked chat users receive a verification link pointing to
     `/dashboard/gateway-verify/:id#t=<urlSecret>`.
   - Nginx serves `/dashboard/gateway-verify/` with `X-Frame-Options: DENY`,
     `Content-Security-Policy` (`frame-ancestors 'none'`), `Cache-Control: no-store`,
     and `Referrer-Policy: no-referrer`.
   - Only a direct dashboard login session (`req.authMethod === 'session'`) with
     a fresh step-up approval (`gateway.identity.link`) can reveal the one-time
     8-character Crockford Base32 `confirmCode`; the user then confirms in chat.

3. **Two-Link `gateway_obo` Intersection Perimeter (`rhob_` credentials).**
   - Short-lived (`30s..900s`, default `300s`) `rhob_` tokens evaluate live at
     every REST and stateless `/mcp` request inside an `AsyncLocalStorage` context.
   - `effectiveScopes = AccountEffectiveScopes ∩ GATEWAY_WORK_PLANE_SCOPES ∩ VenueClearanceScopes`.
   - Zero `root`, `*:admin`, `charter:write`, `phases:write`, or Main escalation
     is ever reachable. `suppressAdministratorArm = true` disables all
     administrator arms across `AuthorizationService`, while `TaskAutomationRole`
     is pinned to `'agent'` (subtask status transitions admit only
     `in-progress | review | stuck` under `GQ4 Option A`).
   - Multi-party rooms default-deny unless bound by a `root` installation/venue
     override, and venue `project_filter_ids` constrain every read and write
     SQL/handler check across Projects, Phases, Tasks, and Reports regardless of
     `RELAYHALL_REPORTS_PROJECT_ACCESS`.

4. **Anti-Oracle Refusal & Runtime Kill Switch.**
   - Out-of-allowlist REST/MCP operations, cross-project probes, and private
     object misses under `gateway_obo` all normalize to byte-identical
     `403 GATEWAY_CLEARANCE_REFUSED`.
   - **Default OFF (fail-closed):** `RELAYHALL_GATEWAY_BORDER_ENABLED` defaults to
     disabled (`false` / unset). Unless `RELAYHALL_GATEWAY_BORDER_ENABLED=true` is
     explicitly set, `/api/gateway/*`, RFC 8693 token exchange, all `rhob_` tokens,
     and the startup/health gateway signature canary are disabled (`503 GATEWAY_BORDER_DISABLED`).

5. **Four-Surface Attribution & Atomic Revocation.**
   - Gateway OBO writes record `via_gateway_service_id`, gateway slug, OBO
     credential ID, and venue reference across `audit_events`,
     `task_stream_entries`, `reports`, and `feed_events`.
   - Standalone `POST /reports` sets `origin = 'gateway'`; `POST /tasks/:id/reports`
     preserves `origin = 'task-report'` while stamping `via_gateway_service_id`.
