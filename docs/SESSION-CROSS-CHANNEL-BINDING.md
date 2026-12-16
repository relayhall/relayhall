# Cross-Channel Session Linkage Specification (`89ce8441`)

## 1. Channel Identity, Transport, Task Evidence, and Attribution Comparison

| Dimension | Native Runtime Channel (`codex`, `claude-code`, etc.) | Board MCP Channel (`source_product = 'mcp'`) |
|---|---|---|
| Session identifier derivation | `HMAC-SHA256(pepper, '<product>\|' + runtime_session_id)` via `telemetrySessionReference()` (`rh.telemetry.pseudonym.session/1`) | `HMAC-SHA256(pepper, 'mcp\|' + credentialId + ':' + bootstrappedAtMs)` via `mcpSessionSeed()` + `telemetrySessionReference()` |
| Transport surfaces | `POST /api/telemetry/events`, `POST /api/telemetry/events/batch`, `POST /api/telemetry/otlp/v1/traces` | Server-side `McpSessionTelemetry.observe()` on MCP `tools/call` + `POST /api/principals/me/brief` (`McpBootstrapService`) |
| Task linkage evidence | Explicit `correlation.task_ids` on `rh.ai.telemetry/1.2` envelopes, admitted only after live `TaskAttributionAuthorityService` read verification (`link_source = 'envelope_correlation'`) | Authoritative board call targets recorded server-side from allowlisted tool arguments (`link_source = 'mcp_read' \| 'mcp_write'`) |
| Model, token, and cost payloads | Carried natively by reporter envelopes (`session_events`) | Zero model/token payloads by design (`kind = 'session'` heartbeats + allowlisted `mcp_action_log` rows) |
| Attribution isolation | Linked Tasks see native tokens/models directly ONLY when the native session carried verified `correlation.task_ids`; never affects Stats totals unless ingested normally | Board `mcp` sessions record zero tokens (`allTokens = 0`) and never fabricate native usage from timestamps or user proximity |

## 2. Historical `beta.259` Empirical Baseline Audit (Counts and Limitations Only)

An aggregate baseline check over the live seven-day `beta.259` snapshot established that **no durable, authenticated shared identifier exists in historical rows**:

- Native sessions: 21/21 carried models and reported 947,793,941 tokens across 5,834 events, with 0 linked Tasks.
- Board `mcp` sessions: 82/82 carried 0 models and 0 tokens across 659 events, with 66 Task-linked sessions (49 linked to multiple Tasks).
- Shared pseudonym references (`sharedDisplayRefs`): 0.
- Temporal overlap ambiguity: 47 of 66 Task-linked Board `mcp` sessions overlapped multiple native sessions (up to 8 overlapping native runs); 9 native sessions overlapped multiple Board `mcp` sessions.

Because historical native and Board rows have different root seeds, zero shared correlation tokens, and heavy multi-session interval overlaps, historical rows **must remain unmatched**. Timestamp proximity, display name, shared connector, shared model, or shared user alone never establishes a match; concurrent, imported, restarted, and forked sessions remain separate unless backed by explicit verification.

## 3. Prospective Cryptographic Binding Architecture

### 3.1 Migration 245 (`session_cross_channel_links`)

Migration `245_session_cross_channel_links.sql` introduces `session_cross_channel_links`:
- Canonical pair ordering (`primary_product < paired_product OR (primary_product = paired_product AND primary_session_ref < paired_session_ref)`), enforcing `primary_product <> paired_product`.
- Closed binding provenance enum `binding_source`:
  - `'mcp_bootstrap_attestation'` — minted at `POST /api/principals/me/brief` and presented prospectively upon native session launch
  - `'envelope_pair_attestation'` — server-verified cross-channel envelope pairing
  - `'operator_verified'` — explicit operator confirmation recorded server-side
- Tamper-evident `attestation_hash` (`^[0-9a-f]{64}$` SHA-256 of presented attestation token).
- Explicit non-destructive revocation (`revoked_at`, `revoked_by`) with partial active uniqueness on `(account_id, connector_id, primary_product, primary_session_ref, paired_product, paired_session_ref) WHERE revoked_at IS NULL`.

### 3.2 Bootstrap Attestation Token and Binding Flow

1. **Bootstrap Issuance (`POST /api/principals/me/brief`)**:
   - After `recordBootstrap(req.credentialId)` persists the live 12-hour epoch, the board derives `(accountId, connectorId)` via `telemetryPrincipalService.derive`, resolves the active root Organization anchor (`resolveActiveOrganizationAnchor`), derives the exact MCP `sessionRef`, and signs a non-secret HMAC-SHA256 binding token (`rhlb_<pepperId>.<bootstrappedAtMs>.<expiresAtMs>.<sigHex>`) using the configured telemetry pepper (`loadTelemetryPepperSet`, domain `rh.telemetry.binding.bootstrap/1`).
   - Returns optional `telemetrySession: { connectorId, sourceProduct: 'mcp', sessionRef, bindingToken, bootstrappedAt, expiresAt }`. No raw credential identifier is exposed.
2. **Prospective Binding (`POST /api/telemetry/session-links`)**:
   - Scoped to `telemetry:write` (no material permission expansion; reuses existing telemetry ingest scope).
   - Derives `(accountId, connectorId)` from the authenticated caller chain (`telemetryPrincipalService.derive`) and enforces `productIsDeclared(derived.descriptor, nativeProduct)`.
   - Validates active Connector-to-Account delegation and active root Organization anchor (`CONNECTOR_ACCOUNT_INACTIVE`, `ORGANIZATION_MISMATCH`).
   - Verifies HMAC signature, pepper ID, exact `(accountId, organizationId, connectorId, mcpSessionRef)` match, and non-expiry (`now <= expiresAtMs`).
   - Confirms both `mcp` and native `(connector_id, source_product, session_ref)` exist in `session_events` under the same `(account_id, connector_id)`.
   - Enforces the **prospective timestamp rule**: `native_last_observed_at + 60s >= bootstrappedAtMs`, rejecting retroactive historical binding with `409 HISTORICAL_BINDING_FORBIDDEN`.
   - Rejects resurrection of previously revoked links (`409 LINK_REVOKED`) and handles duplicate deliveries idempotently (`200 ok`).
3. **Revocation (`POST /api/telemetry/session-links/:linkId/revoke`)**:
   - Scoped to `services:write` and narrowed via `telemetryReadScopeFor`. Sets `revoked_at` and `revoked_by`, immediately removing peer visibility from both Sessions and Task detail surfaces.

### 3.3 Read-Side Security, Non-Double-Counting, and Isolation Invariants

- **Live Authority Checks**: Every peer read enforces `renderTelemetryScopeSql` (`Account` subtree narrowing), `activeConnectorAccountSql` (active Connector delegation), active root `organization_id`, and `filterAuthorizedResources(..., 'read', ..., 'task')` gated on `tasks:read`.
- **Distinct Reporting Surfaces**:
  - `GET /api/telemetry/sessions` and `GET /api/telemetry/sessions/:sessionRef` retain all native and `mcp` rows, per-channel counts, and direct `linkDetails` provenance (`mcp_write`, `mcp_read`, `envelope_correlation`), adding `connectedSessions` only for active verified peers.
  - `GET /api/tasks/:id/sessions` keeps `totals` (`allTokens`, `cost`, `models`) strictly scoped to direct links, surfacing verified peer usage separately under `connectedNativeTotals` and `connectedPeers` with explicit multi-task sharing warnings (`sharedTaskCount > 1` -> full session tokens shown rather than divided or assigned to every Task).
  - `/api/telemetry/stats` and `/api/telemetry/stats/series` remain completely untouched and never multiply or inflate event/token aggregates across Task links.

## 4. Deployment Prerequisites

1. **Database Migration**: Run SQL migration `245_session_cross_channel_links.sql` (listed in `backend/src/migrations/RESERVED`).
2. **Telemetry Pepper Configuration**: Ensure `TELEMETRY_PEPPER` (or `TELEMETRY_PEPPER_SET`) is configured in the board environment so `telemetryPepperConfigured()` returns `true` for bootstrap attestation signing/verification.
3. **Connector Telemetry Descriptor**: Calling Connectors must have an active parent Account/Organization chain and a Connector descriptor declaring telemetry tier > `none` plus the native `sourceProduct` in `declaredProducts`.
4. **Permissions**: No new permission scopes or role grants are required (`POST /api/principals/me/brief` uses self-identity auth; `POST /api/telemetry/session-links` uses `telemetry:write`; `GET /api/telemetry/sessions*` uses `services:read`; `POST /api/telemetry/session-links/:id/revoke` uses `services:write`).
