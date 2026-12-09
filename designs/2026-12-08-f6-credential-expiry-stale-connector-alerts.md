# F6 (`dac2ca71`, `2086738`): Credential-Expiry & Stale-Connector Telemetry Alerts — Design Draft

- **Status:** Design draft for owner sign-off (`E1169`, `E1411`, `E454`; zero runtime code changes yet)
- **Base Inspected:** `86ab63211caa01db5a69241310f4e28530b21296` (`1.0.0-beta.241`)
- **Track / Subtask:** `dac2ca71` (`F6`) / `2086738`

---

## 1. Problem Statement & Live Substrate Gaps

1. **Silent credential expiry:**
   - `principal_credentials` (`062_identity_substrate.sql`) stores `expires_at`, `revoked_at`, and `last_seen_at`.
   - `CredentialLifecycleService.ts` refuses reveals of expired credentials (`409 CREDENTIAL_EXPIRED`), and `humanActs.ts` / `changeTargets.ts` keep `credential.expiry` out of self-service filing (`TARGET_NOT_REQUESTABLE`), **but no read-time surface, Action Center item, or background check alerts a Connector owner when an active credential approaches `expires_at` or expires without a live replacement.**
2. **Silent telemetry outage on previously active Connectors:**
   - `TelemetryAdapterHealthService.ts` (`491–546`) marks silent collectors `stale` at read time after `TELEMETRY_COLLECTOR_STALE_MS`, and reports `status: 'unknown'` when every adapter is `stale` and no fresh quota row exists.
   - `TelemetryQuarantineService.evaluateAlarms()` (`427–495`) only evaluates quarantine flood budgets and logs operator lines; it emits **no owner-visible alert** when an active telemetry-emitting Connector goes silent for hours/days (for example due to an expired API token or wedged outpost).

---

## 2. Design Goals & Non-Goals

- **Goals:**
  1. Surface actionable, self-clearing **credential-expiry** and **stale-connector telemetry** alerts in the Action Center (`NotificationActionsService`) and Connections setup surfaces for the Connector's owning Account (and platform administrators).
  2. Follow `E394` / `E455` derived-state + per-caller seen-mark invariants (no separate mutable alert-queue table; item clears automatically when replaced/retired/resumed).
  3. Preserve strict non-disclosure and lineage concealment: foreign Connectors never surface, and secrets/hashes/host paths never appear in alert metadata or logs.
- **Non-Goals:**
  - Never auto-renew, extend, or mint credentials (`credential.expiry` stays out of automated requests).
  - Never alert on dormant/never-configured Connectors that have never emitted telemetry or collector heartbeats.

---

## 3. Alert Predicates

### 3.1 `credential_expiry` (Connector & Agent Credentials)
A live (`revoked_at IS NULL`) credential on an active (`status = 'active'`) non-human principal (`kind IN ('service', 'agent')`) raises one item per expiring/expired credential when **either**:
- **Expiring soon:** `expires_at IS NOT NULL` AND `expires_at > now()` AND `expires_at <= now() + warn_window` (default `RELAYHALL_CREDENTIAL_EXPIRY_WARN_HOURS=168`, i.e., `7 days`), OR
- **Recently expired without replacement:** `expires_at IS NOT NULL` AND `expires_at <= now()` AND `expires_at >= now() - expired_grace_window` (default `30 days`), AND the same `(principal_id, transport)` has **no** newer live unrevoked credential with `expires_at IS NULL OR expires_at > now() + warn_window`.

- **Item key:** `credential_expiry:<credential_id>`
- **`since` timestamp (for `E455` unseen reset):** `expires_at - warn_window` when warning before expiry, transitioning to `expires_at` when expired (so crossing expiry re-surfaces unseen once even if the pre-expiry warning was marked seen).
- **Automatic resolution:** Clears immediately when the credential is revoked, a replacement credential is issued on the same `(principal_id, transport)`, the principal is disabled/retired/terminated, or `expired_grace_window` elapses.

### 3.2 `connector_stale` (Telemetry Silence on Previously Active Connectors)
An active (`status = 'active'`) Connector principal raises one item when **all** hold:
1. Telemetry has previously succeeded for this Connector (`EXISTS` a `session_adapter_health` row for `source_instance = connector_id::text` with `last_success_at IS NOT NULL`, OR a `telemetry_raw_envelopes` / `telemetry_sessions` record within `90 days`), AND
2. The most recent `GREATEST(last_success_at, checked_at)` across non-`not-collected` adapters and latest ingested telemetry receipt timestamp is older than `TELEMETRY_CONNECTOR_ALERT_STALE_MS` (default `24 hours`, strictly greater than transient `TELEMETRY_COLLECTOR_STALE_MS`), AND
3. Telemetry alerts are not explicitly muted for that Connector (see §6 `Q2`).

- **Item key:** `connector_stale:<connector_id>`
- **`since` timestamp:** `last_activity_at + TELEMETRY_CONNECTOR_ALERT_STALE_MS` (stable across poll ticks while silent; advances cleanly on any subsequent outage after recovery).
- **Automatic resolution:** Clears immediately upon fresh healthy telemetry/heartbeat receipt or Connector retirement/disablement.

---

## 4. Schema, Authorization, Multi-Pod & Runtime Switch Contract

1. **Migration (`E454` Owner Approval Required):**
   - `notification_action_seen` enforces `CHECK` constraint `notification_action_seen_item_key_shape` (`169_notification_action_seen.sql`, updated in `230_action_seen_adjust_kind.sql`).
   - Adding `credential_expiry:<uuid>` and `connector_stale:<uuid>` requires one additive migration `24N_action_seen_expiry_stale_kinds.sql` updating `notification_action_seen_item_key_shape` (exact filename & SHA-256 submitted for `E454` review before merge).
2. **Authorization & Audience (`NotificationActionsService` Parity):**
   - **Login sessions only for Action Center bell/seen:** Owning Account sees alerts for its subtree (`Connectors` and `Agents`); platform administrators (`admin`, `operator`, `orchestrator` / `root`) see active estate alerts scoped by existing `AuthorizationRepository` visibility rules.
   - **Bearer credentials (`Connector` / `Agent`):** `GET /notifications/actions` keeps returning `verify` and `stuck` only; `listForOwner` follows `E467` non-escalation (no foreign details, no secrets, no key hashes).
   - **Fields exposed:** `{ itemKey, kind, principalId, principalHandle, transport?, expiresAt?, lastSuccessAt?, state: 'expiring' | 'expired' | 'stale' }` — never `secret_hash`, `key_id` full secret, hostnames, or raw file paths.
3. **Runtime Feature Switch (`W131` Fail-Closed Pattern):**
   - Guard evaluation and emission behind `RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED` (default `false` in code until TST rehearsal and owner acceptance complete).
4. **Optional Background Alarm / Webhook Parity:**
   - If scheduled logging/webhook delivery is enabled in §6 `Q3`, execution runs under `withPgAdvisoryLock('relayhall.sweeper.credentialExpiryAlerts', ...)` so multi-pod deployments (`eeb383da`) never emit duplicate webhook deliveries.

---

## 5. Planned Surfaces & Test Matrix

- **Backend:** Extend `NotificationActionsService` (`compile`) + unit/PG16 live suites proving: (a) warning threshold + unseen reset across warning->expired transition; (b) automatic clear upon replacement issuance / revocation / telemetry resumption; (c) stale silence ignores never-reported Connectors; (d) cross-account concealment (`stranger` sees zero rows); (e) bearer exclusion.
- **Frontend:** Surface warning/expired/stale pills on `MyConnectionsPage` and `ActionCenter` list with deep links to rotate/issue credential or inspect Connector telemetry health; 3-theme Playwright captures (desktop + mobile 390 px, `0px` overflow).
- **Docs & Gates:** Document `RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED` & thresholds in `docs/observability.md` and `docs/connector-onboarding.md`; pass `check-public-allowlist.py`, `check-doc-terminology.py`, `check-public-residue.py`.

---

## 6. Open Decisions for Owner Sign-Off (`Q1`–`Q3`)

1. **`Q1` (Credential Expiry Windows):** Confirm `7 days` pre-expiry lead warning (`168h`) and `30 days` post-expiry notice retention (clearing immediately on replacement on same `(principal_id, transport)` or principal retirement).
2. **`Q2` (Stale Telemetry Threshold & Dormant Opt-Out):** Confirm `24h` silence threshold after prior telemetry success (`last_success_at IS NOT NULL`) and whether Connectors need an explicit per-Connector `staleAlertMuted` toggle (or whether retiring/setting telemetry tier `none` is sufficient).
3. **`Q3` (Delivery Channels & Migration `E454`):** Confirm Action Center + Bell (`notification_action_seen` migration `24N_action_seen_expiry_stale_kinds.sql`) as Phase 1, and whether optional ID-only webhook events (`credential.expiring` / `telemetry.stale`) should also be emitted under advisory lock.
