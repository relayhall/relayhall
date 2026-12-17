# Changelog

All notable changes to RelayHall.

## [v1.0.0-beta.293] — 2026-12-17

### Wave 22 Stats Work Linked Usage & Estimated Cost Drill-Down, and Wave 21 Test Hygiene

- **Linked Usage & Estimated-Cost Rollups and Model Drill-Down (`d5dcbd421`, `38acafdcc`, Task `de79d9cd` Criterion 7)**: Extended `UsageCostAnalyticsService.ts` SQL `GROUPING SETS` and `buildWallClockSql` with `connectorRollups`, `accountRollups`, `__unattributed__` / `unattributed*` filters on `GET /api/stats/usage-cost`, strict `own` scope isolation (`404 SUBJECT_NOT_FOUND` on unattributed accounts), and zero-delta `reconciliation` checks; added sortable `StatsWorkUsageCostSection.tsx` inside `Stats -> Work` (`Project`, `Connector`, `Group`, `Account`) reusing the shared React Query analytics cache (`usageCostAnalyticsQueryKey`) with expandable single-counted model drill-down and explicit unattributed/missing/unpriced presentation.
- **Test Fixture Clear-Text Storage Hygiene (`c2ec39c60`, `88bb77f3`, `37539c9f`, Track E)**: Replaced test-only literal credential identifiers (`SECRET` -> `CANARY` in `scripts/test-blueprints-examples-budget.py`, `OWN_ENTRY_SECRET` -> `OWN_ENTRY_MARKER` in `cli/test_connector_install.py`) to resolve CodeQL `py/clear-text-storage-sensitive-data` alerts without altering test assertions.

## [v1.0.0-beta.292] — 2026-12-17

### Wave 21 Usage Cost SQL Aggregation, Verifier Prose Classifier, CLI Logging Hygiene, Stats Coverage, and Dependabot Bumps

- **Usage Cost Analytics SQL Aggregation (`39f85dcc8`, Track D)**: Refactored `UsageCostAnalyticsService.getUsageCostAnalytics` to execute project-scope resolution, `GROUPING SETS` rollups (`totals`, `by_model`, `by_group`, `by_project`, `by_bucket`), window-function interval-island merging (`buildWallClockSql`), `LATERAL model_fx_rates` currency conversion, and SQL `LIMIT`/`OFFSET` pagination in PostgreSQL instead of materializing unbounded rows in Node.js; added unit and live PG16 regression coverage (`modelPricingAndUsageCost.test.ts`, `modelPricingLive.test.ts`) and registered `taskReportLinkCensus.test.ts`.
- **Stats Coverage & Cross-Endpoint Parity Tests (`fd8b5af76`, Task `de79d9cd`)**: Added unit and live PG16 coverage for `POST /stats/pricing/preview` (`200` dry-run admin + `403` non-admin/agent), multi-page `/stats/usage-cost` (`page`/`pageSize`) and `/stats/pricing/recalculations` (`limit`/`offset`) pagination, and `/stats/compare` vs `/stats/usage-cost` vs `/stats/work` parity and scoping.
- **Verifier Prose Topic Classifier (`efd3a6b20`, Track A)**: Extended `BENIGN_NEGATIVE_TOPIC_PATTERN` in `TaskReviewerService.ts` with ReDoS-safe bounded patterns covering benign changelog/topic prose while retaining real conflicting-evidence rejection (`TaskReviewerService.test.ts`).
- **Python CLI Sensitive-Logging Hygiene (`bdbbb4bb9`, Track C)**: Redacted `secretRef` output in `cli/relayhall` (`_render_knowledge_digestion`), scrubbed token shapes inside `cli/relayhall_connector.py` (`say`), preserved one-time operator `secretOnce` `stdout` handoff assertions (`test_identity_verbs.py`), and added unit regressions (`test_knowledge.py`, `test_connector_secret_census.py`).
- **Core Backend & Frontend Dependency Updates (`68db96a17`, Track B4)**: Updated `backend` (`@modelcontextprotocol/server` `2.5.0`, `bcrypt` `^6.0.0`, `ws` `^8.23.3`, `zod` `^4.6.7`, lockfile transitive updates), `protocolRevision.ts` (`EXPECTED_MCP_SDK_VERSION = '2.5.0'` digests), `frontend` (`axios` `^1.22.0`, `dompurify` `^3.5.1`, `@typescript-eslint/*` `^8.76.0`, `eslint` `^8.57.1`, lockfile updates), `dependency-policy.json`, and regenerated CycloneDX 1.6 SBOMs (`deployment/sbom/`).

## [v1.0.0-beta.291] — 2026-12-17

### Wave 19 Access Map Relation Latency & Wave 20 Security Hardening / KPI Ellipsis

- **Access Map Relation Latency (`0959088f`, `W19`)**: Accelerated high-degree indirect `mode=relation` trace queries in `AccessMapService.ts` and added live PG16 regression coverage (`accessMapV2PathLive.test.ts`).
- **Frontend Security & XML/ReDoS Hardening (`e1d634d7`)**: Eliminated DTD/XML-bomb parsing and ReDoS patterns in `PluginSidebarWidget.tsx`, `knowledgeSentinels.ts`, and `diagramFrame/main.ts` with targeted unit tests.
- **OTLP, Blueprint & CLI Relay Framing Hardening (`eb7c4b7a`)**: Hardened OTLP parameter type handling (`otlpDecode.ts`), bounded blueprint document loops (`blueprintDocument.ts`), and strengthened relay framing (`cli/relayhall_connector_relay.py`, `test_connector_ring.py`).
- **Linear O(n) Route `If-Match` & Path Normalization Helpers (`966d6840`, `5d5fad42`, `facfe86e`, `0b0e7a00`)**: Replaced polynomial `If-Match` and trailing-slash/Knowledge-suffix regexes with linear O(n) helpers (`ifMatchHeader.ts`, `pathNormalization.ts`, `trimMatchingChar`), hardened `AppearanceEnterprise`, `KnowledgeSourceRegistration`, `TaskElementService`, and `OAuthAuthorizationService`/`IdentityProviderService` against ReDoS, and updated `test_connector_collector.py` SHA-256 `accountPin` test fixtures.
- **Stats Usage & Cost KPI Overflow Ellipsis (`f894793a`, Task `e9535832`)**: Added `text-overflow: ellipsis` to `.rh-kpi-value-line` in `KpiGrid.css` and matching regression test assertion in `StatsUsageCostAndPricing.test.tsx`.

## [v1.0.0-beta.290] — 2026-12-17

### Wave 19 Unified Role-Group Defaults, Warrant Pickers, Connector Capability Sync, Sessions UI Polish, and Forge Cursor Pagination

- **Unified 3-Role Groups & Warrant Pickers (`26a10e1e`, `960c9b2e`, Task `572888df`)**: Added migration `263_unified_role_groups_and_default_warrants.sql` (`scope_default_role_profiles.warrant_id`), enabled Group principals across all three Task roles (`Owner`, `Shepherd`, `Verifier`) and Warrant pickers across Project, Phase, and Task role defaults (`RolePermissionService`, `TaskRoleProfileService`, `DefaultRolesSection`, `RolePermissionPicker`), and aligned default-verifier and group-principal drill anchors.
- **Connector Descriptor Sync & Multi-Instance Bootstrap (`c3ec3dfa`, Task `1f50a257`)**: Persisted `discoveredCapabilities` / descriptor metadata via `ConnectorClientStateService`, preserved `ConnectorHealthNotice` alert dismissals across reloads, and added 4-harness and alternate-origin connector bootstrap tests (`test_connector_l5.py`, `connectorClientStateLive.test.ts`).
- **QA Bounceback Fixes (`f79ec3e7`, `ce785d47`)**: Added `RH-23` current-symlink `SettingsWatch` regression coverage in `test_connector_signing.py`, tightened `TaskReviewerService` negated-failure scrubbing, bounded `pluginHost.ts` `telemetryStats` contracts (`pluginTelemetryStats.test.ts`), and deflaked the daemon ring wake test (`test_connector_ring.py`).
- **Sessions Page Layout & Mobile Expand Scroll (`919a2d43`, `cfc75737`, `RELAYHAL-86`, Task `2935f417`)**: Fixed overlapping `Linked Tasks` chips and provenance labels (`OverflowList.css`, `telemetry-projection.css`) and adjusted `ScrollTable` outer `scrollTop` by the sticky header height delta across inline <-> `Expand table` transitions below `768 px` while preserving nested event scroll offsets.
- **Forge Alert Cursor Pagination (`15f2f431`)**: Followed validated RFC 8288 `Link` cursor pagination headers in `ForgeSecurityAlertService` and `outboundHttp.ts` without appending `page=` query parameters on cursor-paginated endpoints.

## [v1.0.0-beta.289] — 2026-12-16

### Wave 18 Forge Security Alert Intake UI, Task Detail Panel Redesign, Agent Auto-Claim, and Usage & Cost Attribution Sweeper

- **Admin Forge Security Alert Intake UI & `minSeverity` Threshold (`efdf5772`, Track `3112669b`)**: Added migration `261_forge_alert_min_severity.sql` (`forge_alert_sources.min_severity` defaulting to `'high'`, `CHECK` `'critical','high','medium','low'`, always admitting `secret_scanning`), `ForgeSecurityAlertService` filtering (`ignored_below_threshold` while preserving `seenOpenIds` reconciliation), and `AdminForgePage.tsx` source creation, inline threshold update, read-only token/secret masking, Poll/Pause/Delete, and Recent tracked alerts table.
- **Task Detail Stuck, Shepherd Recovery, Stuck Escalations & Verification Dispatch Redesign (`9f7b6aad`, Task `fab56dff`)**: Separated scalar metadata chips (`[data-layout="meta-strip"]`) from full-width structured prose stacks (`[data-layout="prose-stack"]`) with emphasis/calm container hierarchy and `overflow-wrap: anywhere` across `TaskReviewControlsPanel` and `VerifyDispatchPanel`.
- **Agent/Connector `in-progress` Auto-Claim (`2ff83739`, Task `9d54c103`)**: Extracted `executeClaimInTx` and added `SAVEPOINT rh_auto_claim` auto-claim in `TaskManagerDB` (`createTask` / `updateTask` / `moveTask`) for authenticated agent/service principals on unassigned, unleased tasks while preserving active leases, `intendedAssigneePrincipalId`, Shepherd/Verifier separation-of-duties, and human UI flows, plus MCP/skill claim-first guidance.
- **Stats Usage & Cost Historical Attribution Backfill Sweeper & KPI Overflow (`83781908`, Task `e9535832`)**: Added migration `262_session_events_usage_attribution_backfill_index.sql`, hardened `UsageCostAnalyticsService.backfillMissingAttributions` + `sweepBackfillBatches` under `withPgAdvisoryLock`, exposed project-visibility-scoped `recordedFrom` and `pendingBackfillCount` with a partial-history notice, and updated `KpiGrid` + `formatCurrencySummariesCompact` for grouped 2-decimal KPI tiles with full-precision tooltips.

## [v1.0.0-beta.288] — 2026-12-16

### Wave 17 Board Publication Fixes & Project Protocol, Connector Health/Upgrade Improvements, and Wave 16 UI Fixes

- **Board Publication `tasks.subtasks` Fix (`ce6a3c83`, `RH-20` / `a573fa3e`)**: Replaced the non-existent `t.subtasks` column in `BoardPublicationEligibility.ts` with an ordered `jsonb_agg` subquery against `subtasks(task_id, index, title, status)` and added unit + live PG16 regression coverage (`boardPublicationEligibilityLive.test.ts`).
- **Governed Project (`relayhall-project`) Board Publication Protocol (`c4440ca5`, `RB-12` / `05127ab9`)**: Added migration `260_board_publication_projects.sql` widening `board_publication_ledger`/`board_publication_heads` `object_kind` to `('task', 'report', 'project')` and trigger `trg_bp_authz_project_charters`, implemented `evaluateProjectPublicationEligibility` with deterministic project/phase/charter SHA-256 `sourceRevision` and fail-closed `projects:read` + `!is_hidden` broker checks, and added unit + live PG16 tests (`boardPublicationProjectsLive.test.ts`).
- **Manual/Notify Connector Health & Hostname Normalization (`d6487074`, `RH-21` / `RH-24` / `7d4e835f`)**: Suppressed false `binding_unknown`/`device_unknown` blockers on healthy `manual_only`/`wakeRing: not_supported` harnesses while keeping explicit refusal/stale/offline blockers, rendered calm informational notices, and added `normalizeHostnameComparisonKey` + `resolveDistinctReportedHostnames` upgrade-aging and confirmed-fingerprint deduplication across BE inventory/telemetry and FE `.conn-warn` banners.
- **Seamless Instance-Trust Upgrade & Daemon Restart/Skew Checks (`a54c53e7`, `RH-22` / `RH-23` / `e715a067`)**: Added companion `.instance.sig` + `publisherKeyFingerprint`/`publisherPublicKeyBase64` on `served-set` so legacy `trustRoot="instance"` clients upgrade cleanly while keeping `trustRoot="publisher"` fail-closed, plus automatic `systemd`/`launchd`/`schtasks` daemon restart and `SettingsWatch` target-change exit on `connector update` and live daemon skew warnings in `connector check`.
- **Clear Custom CSS Step-Up Enforcement (`b1faf2f7`, `18f8c523`)**: Required `appearance.custom_css.clear` step-up inside the locked transaction on `DELETE /api/appearance/custom-css` (returning `403 STEP_UP_REQUIRED` with zero history/CSS mutation on refusal) and wired `StepUpDialog` + error banner in `AppearanceAdvancedTab.tsx`.
- **Access Map Sequential Expand Scroll Anchor (`b7dafa61`, `RELAYHAL-103` / `58bb8c44`)**: Replaced transient `pendingAnchorRef` in `AccessMapCanvas.tsx` with persistent `activeAnchorNodeIdRef` + `prevTileCoordsRef` inside `useLayoutEffect` so sequential branch expansions, modal-confirmed `Load all`, and async `branchesByNode` updates preserve the interacted tile's screen position.
- **Knowledge Graph Accessible Reset View Coverage (`8d9d7c39`, `RELAYHAL-55` / `59035266`)**: Added `userEvent` `Enter`/`Space` keyboard activation regression tests from Stage 2 drill-down in `KnowledgeVaultGraphTab.test.tsx`.

## [v1.0.0-beta.287] — 2026-12-16

### Wave 16 Security Alert Intake, CodeQL Remediation & Noise Filter, Access Map Path Latency, Branded macOS Notifications, and Live Model Discovery

- **Automatic Forge Security & Dependency Alert Intake (`2a8b8791`, Track `3112669b`)**: Added `259_forge_security_alert_intake.sql` (`forge_alert_sources` and `forge_security_alerts`), `ForgeSecurityAlertService` + `/api/forge-security-alerts` routes (read-only token encryption/attestation, optional inbound HMAC-SHA256 webhook verification, idempotent deduplication, and task creation/reopening), and `forgeSecurityAlertSchedule` background polling.
- **CodeQL Security & Hygiene Remediation (`afe87e2c`)**: Hardened URL scheme/origin validation, log-injection scrubbing, prototype-pollution guards, and workflow/test regressions across `backend/src/routes/{plugins,scim}.ts`, `backend/src/services/{AppearanceEnterprise,PrincipalService,StepUpService,TaskContentConsentService,pluginTheme}.ts`, `cli/relayhall_connector_{relay,ws}.py`, `frontend/src/components/appearance/AppearanceOrbCard.tsx`, and `frontend/src/components/knowledge/markdown/knowledgeMarkdown.ts`.
- **CodeQL Noise-Filter Configuration (`f2f605c4`)**: Added `.github/codeql/codeql-config.yml` excluding test, script, QA, and example paths while preserving default security queries (`disable-default-queries: false`), plus byte-identical `.github/workflows/codeql.yml` and `.gitea/workflows/codeql.yml` gated to `github.server_url == 'https://github.com'`.
- **Access Map Multi-Hop Path Latency Under 2s (`b04ddde5`, Track `5d16bbd1`)**: Optimized `AccessMapService.path()` multi-hop relation traversal and branch expansion so cold/warm principal-to-target relation traces complete under 2 seconds with existing unit and live regression coverage.
- **macOS Branded Connector Notifications (`d66f507e`, Track `8e671641`)**: Updated `cli/relayhall_connector_notify.py`, `cli/relayhall_connector_ring.py`, and `scripts/build-connector-bundle.py` with pure-stdlib `.icns` icon synthesis (`relayhall-icon.icns`) and `RelayHall.app` bundle identity for macOS desktop notifications.
- **Live Model & Effort Discovery Across Connectors (`9d3dd96a`, Track `242fbcd3`)**: Extended `cli/relayhall_connector_setup.py` and `cli/relayhall_connector_hermes.py` for Codex (`~/.codex/models_cache.json` + `config.toml`), Claude Code (`~/.claude/settings.json` + canonical aliases), and Hermes/Antigravity user install-path resolution, updated `HARNESS_DEFAULT_EFFORTS` to `(low, medium, high, xhigh, max)` for Codex and Claude Code, and normalized legacy `reasoningEffort` descriptors to `effort`.

## [v1.0.0-beta.286] — 2026-12-16

### Wave 15 Retired Connector Toggle, VS Code Onboarding/OTLP Completion, and Usage Limits Preferences

- **Action Center Retired Connectors Toggle (`5183af93`, Track 15A)**: Exposed `connectorRetired` across `TelemetryProjectionService` (`presenceLegacy` and `presenceRollup`), excluded retired connectors by default from the Reporting sources grid and dropdown, and added an opt-in `Show retired (N)` toolbar toggle with `Retired` badges and `Clear all` reset.
- **VS Code Connector B2-B7 Completion (`544758fa`, Track 15B)**: Completed VS Code pairing/onboarding instructions (`/connectors/client` + Ed25519 `served-set` + CLI install), Copilot `service.name` aliases (`copilot-chat`/`github-copilot`), `127.0.0.1` loopback OTLP relay custody, `/connectors/setup` flags + `docs/connectors.md`, `relayhall_connector_client_get` missing-prerequisite/verification diagnostics, and OTLP metric delta temporality handling (`docs/observability.md`).
- **Usage Limits Authorized Connector Scoping, Preferences & Settings UI (`15d64401`, Track 15D)**: Added `258_plugin_usage_preferences.sql` and `PluginUsagePreferences` + `UsageQuotaService.readAuthorizedConnectors(accountId)`, additive authorized-connector/preferences delivery on `GET /plugin-host/:name/{bridge,settings}`, account-scoped `PUT /plugin-host/:name/settings/account` preference persistence, and Core `UsageLimitsSettingsSection` sidebar picker and shared-account deduplication controls.

## [v1.0.0-beta.285] — 2026-12-16

### Public-Release Residue Scrub & Packaging Parity

- **Public-Release Residue Scrub (`ab799cd8`)**: Replaced internal deployment domain strings, workstation fixture labels, and launchd identifier (`com.relayhall.connector.<name>`) across CLI tests, example scripts, `scripts/drill-cs5-auth.py`, and frontend connection/session unit tests with neutral `.example.org` / `.example.test` / placeholder fixtures.

## [v1.0.0-beta.284] — 2026-12-16

### Wave 14 Assigned Verifier Subtask Skip Authority, Antigravity Effort/Doctor Discovery, and Evidence Gate Quote Hygiene

- **Assigned Verifier Subtask Skip Authority (`773b4c22`, Track 14D)**: Exported `hasIndependentVerifierStanding()` in `TaskCompletionAuthority.ts` and allowed assigned independent Verifier agents in `TaskManagerDB.updateSubtaskStatusById()` to set `skipped` (preserving skip notes in `subtasks.note` and marking `verdictEligible` true) while keeping non-Verifier agents and owner-claimants restricted with `403`.
- **Antigravity `--effort` Compatibility & `doctor` WinGet Discovery (`5c55678b`, Track 14E)**: Added `_agy_model_supports_effort()` in `cli/relayhall_connector_antigravity.py` so `gemini-pro-orchestrator*` and tier-suffixed models omit `--effort`, extended `resolve_agy_binary()` for WinGet `Microsoft/WinGet/Links` and `Packages/Google.AntigravityCLI_*` paths, and aligned `connector doctor` `harnessCli` and `harnessEnvironments["antigravity"]` discovery in `cli/relayhall_connector.py`.
- **Evidence Gate Remaining Benign Phrases (`829d9402`, Track 14F)**: Expanded per-line `BENIGN_NEGATIVE_TOPIC_PATTERN` scrubbing in `TaskReviewerService.ts` (preserving Owner ruling E762) for `failure alert/toast/notice/indicator/warning` phrases, meta-signal taxonomy quotes, and negated-finding clauses while keeping genuine failure and mixed lines rejected.

## [v1.0.0-beta.283] — 2026-12-16

### Wave 14 Evidence Gate Signal Hygiene & Antigravity Connector CLI Isolation

- **Evidence Gate False-Positive Fix (`fefeba5b`, Track 14A)**: Stripped inline markdown formatting before test-signal evaluation in `TaskReviewerService.extractReportSignals()` and added `hasNegativeTestSignal()` so zero-count test summaries and benign compound topic phrases (`fail-closed`, `failure-handling`, `failed5xx=[]`) pass cleanly while mixed or genuine failure lines remain caught.
- **Antigravity Connector Isolation & Mode Flags (`08200f41`, Track 14B)**: Added optional `merge_stderr=False` support to `OwnedChild` and `run_bounded` in `cli/relayhall_connector_proc.py`, updated `agy_isolates()` in `cli/relayhall_connector_antigravity.py` to capture `--help` output emitted on `stderr` (with 4-arg stub runner fallback), and updated `AGY_MODES` (`accept-edits`, `auto`, `plan`) so non-implement runs pass `--mode plan` instead of unrecognized `--mode default`.

## [v1.0.0-beta.282] — 2026-12-16

### Wave 13 Access Map Trace Path Clean-Exhaustion, Symmetry & Direction-Guard Fix

- **Access Map Trace Path Clean-Exhaustion & Symmetry (`37c1af53`, Track 13A-v2)**: Added `SYMMETRIC_EXPLORER_TARGETS` clean-exhaustion early termination per side (`backwardTruncated` / `forwardTruncated`) in `AccessMapService.path()` so high-degree unconnected account-to-object queries exit after reverse-BFS exhaustion (`0` forward expansions in `mode === 'access'`, targeted `home-group` / `knowledge-attached` check via `checkRelationPrincipalAsymmetricFromStart()` in `mode === 'relation'`) while preserving full traversal on asymmetric targets (`tool`, `tool-area`, `knowledge-compartment`, `knowledge-source`, `group`) or truncated backward searches. Added `wantDir` (`pageHint.direction`) guards across `collectNeighbours()`, `wantForExpand` noisy principal-arm gating in `expandAdmittedNode`, and depth-0 tier-0 direct-hit fast-path without altering `/access-map/neighbours` or R5 parity (`No connection you can see`).

## [v1.0.0-beta.281] — 2026-12-16

### Wave 13 Access Map Trace Path Timeout Fix, Viewport Fold/Load-More Anchoring, and Searchable Why & Simulate Pickers

- **Access Map Trace Path Timeout Fix (`f484cbec`, Track 13A)**: Updated `AccessMapService.path()` to expand `backwardLayer` first whenever non-empty on `mode === 'access'` from principals to non-principal objects, guard principal forward expansion (`restrictPrincipalForward`) to structural edges or direct target matches, and return shortest-hop paths cleanly within a `3,000 ms` soft budget while keeping E1325 uniform `504 ACCESS_MAP_TIMEOUT` on zero paths past the hard deadline.
- **Access Map Viewport Tile Anchoring (`8883e664`, Track 13B)**: Added `pendingAnchorRef` + synchronous `useLayoutEffect` camera-offset preservation in `AccessMapCanvas.tsx` so toggling, loading more, or loading all branch tiles keeps the interacted tile pinned at the same viewport coordinates across async updates while resetting cleanly on `Fit`, `100%`, `Fold all`, `centreId` changes, or new traced paths.
- **Access Map Searchable Why & Simulate Pickers (`c3b5bbbb`, Track 13C)**: Extracted `AccessMapNodePicker` and replaced raw UUID forms in `Why can this principal reach…?` (Principal + Target searchable pickers) and all five `Simulate change` modes (`membership`, `objectRole`, `phaseRole`, `grant`, `toolAudience`), moving manual UUID inputs into collapsed `Advanced` details sections.

## [v1.0.0-beta.280] — 2026-12-15

### Wave 12 Codex Verifier Reliability, Branded OS Notifications, Step 3 Setup Order, Human Directory Last-Seen & Sorting, Telemetry Freshness, Knowledge Coverage, and About Links

- **Codex Verifier Reliability & Reconcile Starvation Fix (`376c3061`)**: Required non-empty `tools/list` in `McpProxy` before writing `mcp-ready.json`, tracked monotonic `toolCalls`, mapped zero-tool-call or unready verification exits to transient `RUN_MCP_UNREACHABLE`, skipped settled `VERIFY_ALREADY_ATTEMPTED` entries at zero `PULL_PER_PASS` cost in `reconcile()`, and re-verified when `task.updatedAt` advances.
- **Branded RelayHall OS Notifications (`58f0fbfa`, `8e671641`)**: Bundled `cli/relayhall-icon.png` and `cli/relayhall-icon.ico` into `.pyz` and top-level payloads (`cli/relayhall_connector_notify.py`), added per-user Windows `HKCU\Software\Classes\AppUserModelId\RelayHall.Connector` toast cards with `appLogoOverride` and `Open Task` deep-links, plus Linux `notify-send -a RelayHall -i` and macOS `osascript` parity without Task free-text exposure.
- **Connect Agent Wizard Step 3 Tab Order (`4b6426d2`)**: Aligned `PairingSetupPane` Step 3 (`Connect`) ahead of `Invite to Project` (`#4b6426d2` layout) across wizard and My Connections tests.
- **Admin Identities Human `Last seen` & Sortable Headers (`f7521e57`)**: Propagated live `LoginSessionService.mint`/`touch` updates to `principalService.bumpLastSeen`, computed `GREATEST(principals.last_seen_at, MAX(auth_sessions.last_seen_at))` in `PrincipalService`, added bidirectional asc/desc keyset-cursor sorting across `kind`/`handle`/`role`/`harness`/`status`/`last-seen`, and added clickable sortable column headers in `PrincipalsPage`.
- **Sessions Detail Card Polish & Stale `COLLECTOR_ERROR` Retirement (`e09df1aa`)**: Recorded healthy `local-quotas` snapshots cleanly, retired generic silent `COLLECTOR_ERROR` rows older than 5 minutes after newer OTLP/native telemetry to `stale`, and rendered bordered metadata/usage summary cards, `formatModelCallDuration`, and model chips on `SessionsPage`.
- **Knowledge Coverage, Timeout Partial-Answer Surface & Bootstrap Skill Clarification (`a80ac3b0`)**: Preserved `sourcesConsulted` / `sourcesTimedOut` provenance through `KnowledgeFanoutExecutor` and `KnowledgeCoverage` for partial answers and clarified `relayhall-connector-bootstrap` reporting boundaries.
- **About Page Links Polish (`cb02b520`)**: Pointed `Documentation` (`DOCS_URL`) to `https://relayhall.com/docs/` and replaced the About blueprint guide link with `Training videos` (`TRAINING_VIDEOS_URL` = `https://relayhall.com/training/`) while keeping `BLUEPRINT_GUIDE_URL` exported for `BlueprintsPage`.

## [v1.0.0-beta.279] — 2026-12-15

### Wave 11 Auto-Warrant Task Delete Fix, Windows UTF-8 CLI & Same-Digest Client Refresh, and Antigravity Runner Role Readiness

- **Auto-Warrant Task Delete Fix (`c8c7c503`, Migration `257_auto_warrant_task_delete_fix.sql`)**: Fixed `DELETE /tasks/:id` `DB_CHECK_VIOLATION` by widening `warrants_auto_managed_fields_ck` for revoked/expired auto-managed warrants, installing `trg_tasks_revoke_auto_warrants_before_delete`, and revoking task auto-warrants inside `TaskManagerDB.deleteTaskWithin`.
- **Windows CLI UTF-8 File Reads & Fallback Parity (`ecb014c1`, `849bf3b9`)**: Forced `encoding="utf-8"` across remaining text `open()` paths in `cli/relayhall` so Windows runs without `-X utf8` handle UTF-8 token, config, and `--file`/`--usage-file` inputs cleanly alongside verified HTTPS CLI guidance.
- **Antigravity Unattended Runner Doctor Readiness & Live Handshake Coverage (`11b11f29`, `5a0511d6`)**: Surfaced `roleReadiness` (`worker`, `shepherd`, `verifier`) with scope widening hints in `relayhall connector doctor`, added live stdio MCP handshake, Shepherd tool filtering, Windows `.cmd` binary checks, and `scripts/antigravity-runner-mutations.py`.
- **Same-`sourceDigest` Connector Update Refresh (`d1c4e344`)**: Updated `cli/relayhall_connector_layout.py` (`_refresh_existing_app_dir`) to atomically refresh verified `manifest.json`, `manifest.json.sig`, `runtime.ref`, and `board.json` history when a release preserves an existing `sourceDigest`, with deterministic `ZipInfo` test fixtures.

## [v1.0.0-beta.278] — 2026-12-15

### Wave 10 Review Controls, Owner Self-Approval, Connections Banner Collapse, Report-Link 500 Fix, and VS Code Fallback Telemetry

- **Verifier-Escalated Stuck Guard (`1f225c9f`, `b22f634c`)**: Refused generic `PATCH /tasks/:id` from bypassing Verifier-escalated `Stuck` tasks (`TaskManagerDB`), preserving dedicated review/escalation resume controls with live and unit test coverage.
- **Account Owner Authority-Edit Self-Approval (`bf5e865d`, `d06ac72e`, `0ebd4542`)**: Enabled Account Owners to self-approve connector `authority-edit` requests strictly within held standing authority (`authorityEditStanding`, `ApprovalService`, `ApprovalHubService`, `AuthorityEditExecutor`, `MyRequestsService`), updating Approvals Queue and `UnifiedApprovalReviewCard` decidability.
- **Connections Health Banner Default Collapse (`c5a18dae`, `262934f4`)**: Changed `ConnectorHealthNotice` on `Settings -> My connections` to start collapsed by default while keeping expand-on-demand, summary counts, and persistent `Acknowledge & close` behavior.
- **Report-Task Linking 500 Fix & Role-Vehicle Recompute Guard (`0854bb00`)**: Mapped `AssignmentAccessError` on `POST /reports`, `PATCH /reports/:id`, and `POST /tasks/:id/report-links` to HTTP error status/code/field (`reports.ts`, `tasks.ts`) and guarded `AccessVehicleService.recompute` against stale/dead assigners or exhausted warrants via `conferralSkipReason` and `grant.reference_skipped` audit with unit and PG16 live tests.
- **VS Code Fallback Onboarding Telemetry Setup (`141ef6f4` B1, `c2f60dcc`)**: Completed Option 2 fallback telemetry prompt setup (`vscodeFallbackTelemetrySteps`) consuming `telemetrySetup` hints with opt-out and credential-isolation guardrails, verified across CLI pytest, Express `connectorPairing`, and `ConnectAgentWizard` Vitest tests.

## [v1.0.0-beta.277] — 2026-12-15

### Hotfix: Connector Device Inventory JSONB Scopes & Transport Casting (`DEVICE_INVENTORY_FAILED`)

- **Connector Device Inventory SQL Fix (`2c2f403a`)**: Fixed `ConnectorDeviceBindingService.listInventory` (`backend/src/services/ConnectorDeviceBindingService.ts`) to cast `pc.transport::text` and expand `principal_credentials.scopes` (`JSONB`) via `LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(pc.scopes) = 'array' THEN pc.scopes ELSE '[]'::jsonb END)` instead of `unnest(pc.scopes)`, eliminating `HTTP 500 DEVICE_INVENTORY_FAILED` on `GET /api/connectors/device-inventory` with live PostgreSQL 16 coverage (`connectorDeviceInventoryLive.test.ts`).

## [v1.0.0-beta.276] — 2026-12-15

### Connector Ring & Bootstrap Hardening, Persisted Health Notice Dismissals, Sidebar Display Name, and QA Fixes

- **Connector Ring Immediate Wake, MCP Ready Handshake & Bootstrap CLI (`51ceb09b`)**: Removed transient wake delay via immediate ring wake on valid triggers, verified MCP readiness before proceeding, derived dynamic origin and descriptor sync cleanly, added `agy` doctor readiness checks, and standardized bootstrap documentation (`skills/relayhall-connector-bootstrap/SKILL.md`).
- **Persisted Connector Health Notice Dismissals & Connect Wizard Hardening (`fd32b262`, `7c8eb87d`)**: Added migration `256_connector_health_notice_dismissals.sql` and `ConnectorHealthNoticeService` to persist dismissible health/version notices per principal, classified API-only and `metrics:read` connectors cleanly, fixed `retireService` SQL column handling, and hardened `ConnectAgentWizard` origin and draft cleanup.
- **Role Owner Invoke, Access Ceiling Search, Sessions Bounds & Sidebar Identity (`963e406a`, `ed79f637`)**: Fixed role-profile owner invocation (`RELAYHAL-87`), bounded Sessions page horizontal/table scrolling (`RELAYHAL-74`), improved Access Manager ceiling-rule search (`RELAYHAL-97`), and surfaced signed-in account `displayName` (falling back to handle) in desktop and mobile Sidebar headers (`70809fb8`).
- **Review Evidence UI Refinement & Wave 10 Regression Coverage (`6f6a7e02`, `6753b833`)**: Added collapsible disclosures and Markdown rendering to `NativeReviewPanel` (`1083e8af`), and closed Wave 10 enterprise appearance & orb regression test assertions (`18f8c523`, `e21e49ad`).

## [v1.0.0-beta.275] — 2026-12-15

### Wave 8–10 Unified 3-Role Workflow, Cross-Device Connectors, Antigravity Unattended Runner, and Telemetry & Evidence Hardening

- **Unified 3-Role Workflow, Default Worker Role & Warrant Scoping (`e1073c6e`, `50126c66`, `144cacb0`, `24168497`, `c48bf655`)**: Unified Worker, Shepherd, and Verifier role profiles across backend (migration `255_default_worker_role.sql`) and frontend (`TaskRoleProfilesSection`, `DefaultRolesSection`, `RolePermissionPicker`, `ExecutionProfileEditor` read-only guard), accepted top-level `shepherdWarrantId`/`verifierWarrantId` on `POST /tasks`, and filtered Shepherd and Verifier warrant queries strictly by `connectorPrincipalId`.
- **Cross-Device Connector Contacts, Health Notices & Ring Reliability (`79f9d6ec`, `18e139d9`, `bfb05e42`, `f194f595`, `b76b89ea`)**: Persisted service contact platform, capabilities, and `adapterQualification` readiness via connector device-bindings heartbeats, surfaced connector health and version-drift notices in UI, fixed CLI notification/toast task links to `/dashboard/tasks`, eliminated trust-check recheck hangs, marked MCP readiness, and deferred `attempted` on transient ring outcomes.
- **Unattended Antigravity Runner & CodeMap Skill Parity (`2c393207`, `aa20381c`)**: Added the isolated unattended Antigravity runner adapter across all roles and updated the `relayhall-code-map` skill with CLI parity and no-local-graphify enforcement.
- **Wave 10 Skill Validation, Reporting, Shepherd Recovery, and Telemetry End-to-End Fixes (`ccce9e39`, `e57fd214`, `f5c89e68`, `1dd923b7`)**: Surfaced field-level skill draft validation errors beside invalid fields (`RELAYHAL-50`), added `RELAYHAL-44` owner/admin/revoked refusal tests and multi-host Reporting sources indicator, added live PostgreSQL 16 and rendered UI evidence assertions for Shepherd recovery (`1083e8af`), and prevented `/sessions` `reportedUsage` self-shedding with end-to-end trace tests (`2884af02`).

## [v1.0.0-beta.274] — 2026-12-14

### Wave 7 Live Connector Runtime Fixes, Kanban Search+Sort SQL Fix, and Access Map Bidirectional Path Tracing

- **Codex MCP Auto-Approval, Windows Toast Labels & Hermes Ephemeral Auth / Run-State (`cb15a1cd`)**: Added `default_tools_approval_mode="approve"` to Codex's inline `mcp_servers.relayhall` config for `codex exec`, extended `KIND_TEXT` and made `toast_xml` fall back cleanly for protocol-3 wake kinds (`armable`, `orchestrate`, `possibly_stalled`, `review_waiting`, `guidance`), staged Hermes Docker `auth.json` ephemerally (`0o700` `hermes-home`, `0o600` `O_EXCL`) with zero-wipe scrub in `remove_run_folder`, and switched Hermes Docker mount/home paths to `/rh-run-state` while scanning `agent.log`, `gateway.log`, and `mcp-stderr.log`.
- **Kanban Search+Sort SQL Binding & Access Map Bidirectional Path Tracing (`6fcbe24a`)**: Fixed `TaskManagerDB.buildTaskWhere` so the 7 search-relevance `ORDER BY` parameters are pushed only when `!filters.sortBy` across all 5 callers (`queryBoardColumns`, `selectTasks`, `queryTaskIds`, `queryScopeRows`, `queryArchivedFinishedScopeRows`), and upgraded `AccessMapService.path()` with pre-admission edge filtering and layer-by-layer meet-in-the-middle bidirectional BFS (`bounds`, `504` budget, P1 completeness, and concealment preserved).

## [v1.0.0-beta.273] — 2026-12-14

### Wave 6 Unattended Runners, Header & Kanban Grouping UI, Windows UTF-8 CLI / Skills, and Map & Activity Coherence

- **Codex Unattended `approval_policy="never"` & Hermes Docker Option A Runner (`c3d42ea3`)**: Updated `cli/relayhall_connector_ring.py` to pass `-c approval_policy="never"` on read-only/non-implement Codex runs so MCP calls execute unattended; added Docker container runner support (`dockerImage`, `model`, `provider`, `authFile`, `envFile`, `dockerBinary`, fail-closed `RUN_UNISOLATED`, `stream-json` parsing) and `scripts/build-hermes-runner-image.sh`.
- **Task Detail Header Alignment & Unified Kanban `Group` Dropdown (`937bd663`)**: Aligned `.task-detail-labeled-control` prefix and `<select>` vertical centers across desktop/tablet/mobile (`frontend/src/pages/TaskDetailPage.css`) and replaced the standalone `Group by person` toggle with one compact `Group tasks by` dropdown (`none`, `person`, `phase`, `project-phase` with nested Phase headers, `?group=` URL sync, and non-virtualized grouped columns).
- **Windows `cp1252` CLI UTF-8 Fix & HTTPS CLI Fallback Guidance (`45c058f3`, `ecb014c1`)**: Reconfigured `sys.stdout`/`sys.stderr` to UTF-8 at startup in `cli/relayhall`, launched Windows `relayhall.cmd` with `-X utf8 -I` (`scripts/build-connector-bundle.py`), and documented zero-MCP/zero-SSH local HTTPS `relayhall` CLI usage across `skills/relayhall-connector-bootstrap/SKILL.md` and `cli/relayhall_connection_skill.py` (`connection-skill-block.json`).
- **Map Project Tile Stats & Cross-Platform Activity Coherence (`6cb45716`, `a766ec52`)**: Defaulted `GET /tasks/graph?includeArchived=true` to include `'archived'`, derived Organic Project/lane/band `facts` from original nodes while placing archived tiles in `ORGANIC_CORE`, preserved `archivedFinished` across delta reconciles, removed the `envelope_correlation` bypass from `SessionTaskLinkService.ts` `isFocusedTask`, and unified muted `Active elsewhere` / `Referenced` UI & glow states (`TaskCard`, `TaskSessionLine`, `TaskAgentSessionsPanel`, `mapActivityGlow.ts`).

## [v1.0.0-beta.272] — 2026-12-14

### Wave 5 CLI Codex `--disable apps` Isolation & Hermes `stderr_sink` Fix (`ea1fb3aa`)

- **Codex Store `0.177.4` `codex_apps` isolation (`cli/relayhall_connector_ring.py`)**: Added `_CODEX_DISABLE_RE` and `codex_isolation_caps(binary, env, runner=None)` to detect `--disable` support cleanly on `codex exec --help` while keeping `codex_isolates` intact, and updated `harness_invocation` + `Ring._run`/`Ring._work` to pass `--disable apps` alongside `--ignore-user-config` on capable Codex builds (omitted cleanly on legacy builds without `--disable`).
- **Hermes `stderr_sink` supervision wiring (`cli/relayhall_connector_ring.py:1114`)**: Extended `supervise(...)` to pass `stderr_sink` for both `codex` and `hermes` so `summarise_stderr` invokes `hermes_module.summarise_hermes_stderr(...)` and captures Hermes `mcpServers` / `model` verdicts.
- **Tests & Mutation Anchors (`cli/test_connector_ring_shepherd.py`, `cli/test_connector_hermes.py`, `scripts/connector-ring-mutations.py`)**: Added unit tests for `codex_isolation_caps`/`--disable apps` and Hermes `stderr_sink` supervision, and updated the 3 Codex mutation anchors in `scripts/connector-ring-mutations.py`.

## [v1.0.0-beta.271] — 2026-12-14

### Wave 5 Core Hardening, K1 Race, Native Guard & P1 CI Controls (`9b761f09`)

- **Core Hardening & Verifier Profile Controls (`78642764`)**: Hardened K1 lease/takeover race behavior, documented/aligned MCP action schema digests (`docs/mcp.md`, `c4McpPostureGate.test.ts`, `c4McpSurface.test.ts`), enforced native execution guard (`nativeExecutionLive.test.ts`), added verifier profile connector negative-control drill (`scripts/verifier-profile-connector-mutations.py`), and preserved unified blueprint runtime drill anchors.
- **P1 Batch A Controls & CI Parity (`476bc336`)**: Hardened Batch A negative controls (`9b761f09`) while preserving full-tier CI parity.
- **P1 Batch B: No-CSP DOMPurify, Disposable Drills, Planner Cost, Workflow Continuation & Specific Refusals (`f71780bc`)**: Added no-CSP Playwright DOMPurify browser proof (`scripts/dompurify-no-csp-browser-test.mjs`), converted 20 mutation drills to disposable git checkouts (`scripts/drill_copy.py`), added JIT/`jit_above_cost` and shrunk-board planner controls (`scripts/authorization-planner-cost-mutations.py`), enforced `ci-run-all.py` + `verdict` gate continuation across all workflows (`scripts/check-workflow-shape.py`), and tightened per-arm error-code assertions across 4 live suites.

## [v1.0.0-beta.270] — 2026-12-14

### Auto-Warrants, Wave 3 (K8s Scale, E1516 UI, Knowledge Deadline, B1–B7), and Wave 4 Hardening

- **Auto-Warrants (`6b8cd289`, migration `254_auto_task_role_warrants.sql`)**: Added automatic narrow single-task `auto_managed` Warrants for `Permission: Auto` Worker, Shepherd, and Verifier roles (pinned Task/Reports/Project/Phase read+act profile, role-narrowed mintable scopes, `max_concurrent = 1`, `4h`/`2h` age caps, on-demand mint/dispatch refresh, automatic revocation on `completed`/`archived`/role-change/`verification_none`, manual Warrant precedence, immutable `AUTO_WARRANT_IMMUTABLE` guard on `warrant.edit`, `All`/`Auto`/`Manual` `/warrants` origin filter, and `G(Task)` separation of duties).
- **Multi-Replica Kubernetes Scale & W135-B Rolling-Deploy Guard (`eeb383da`)**: Added configurable rolling-update/Recreate Helm strategy, RelayBrain `k8s-remote` S3 CAS / PostgreSQL advisory-lock leader-lease manifests, round-robin LB + live PG16 `LISTEN/NOTIFY` multi-replica drill (`scripts/drill-k8s-multi-replica.py`), and W135-B >100-reader scoped deletion verification.
- **E1516 Companion OCR/Vision UI & Descriptor v11 Parity (`7ccea40c`)**: Added config-driven OCR (`tesseract`/`local`/`external`, protocol mode, page cap), Vision captioning (`off`/`local`/`external`, token cap), local transcription endpoint validation, E1259 consent warnings, and Descriptor v11 `lifecycle-state-digest` parity.
- **Knowledge Search Deadline, Coverage & Neighbourhood Docs (`593eb779`, `1fd5de08`)**: Prioritized fast Board execution ahead of slow remote sources, added bounded per-leg `caller_deadline` vs `source_deadline` diagnostics, added `Retry incomplete sources` recovery, wired cancellation across UI/MCP, documented non-full depth-2 curator omission (`docs/knowledge-search.md`), and added Core HTTP depth-2 parity coverage.
- **B1–B7 Connector & Runner Security (`141ef6f4`, `94da35d1`)**: Emitted `telemetrySetup` hints in `POST /connectors/pairing/exchange`, aligned CLI `service client-status` diagnostics, enforced Core Ed25519 invoker-assertion group allowlist in `examples/semaphore-runner`, and refreshed signed 5-platform connector client bundles (`1.0.0-beta.270`).
- **Query Plans, CS-5 Auth Drill, Tools v1.2 Spec & CI Hardening (`2bc7b303`, `9b761f09`, `dac2ca71`)**: Eliminated `objectRoleSharingLive` Report predicate plan blowup via exact/wildcard Grant split and `EXISTS` semi-join (`61513a5c`), factored `AccessExplorerService` `delegation-chain` gates via two-pass `CROSS JOIN LATERAL` (`~11x` faster `verdict()`), added reproducible CS-5 §14 auth & step-up drill (`scripts/drill-cs5-auth.py`, wired in full-tier CI), published reconciled `docs/tools.md` (`Tools v1.2`), documented Windows `R-C2` Codex telemetry (`docs/observability.md`), stabilized 8 fast-CI async/timing tests (`6afd0902`), enforced `--describe` across all 114 mutation drills + `w3-red-proofs.js`, hardened `notifications-timeline-mutations.py` cleanup, updated `mcpDerivedSessionsLive` allowlist, and synced `scripts/ci-local.py` with `docs/ci.md`.

## [v1.0.0-beta.269] — 2026-12-13

### Wave 2 Cross-OS Unified Connector, Hermes Harness, Runner Contract, and Nginx Client Proxy

- **Cross-OS Unified Connector for macOS & Linux (`0a28749d`)**: Added macOS Keychain + `launchd` and Linux Secret Service / fail-closed `0600` `$XDG_DATA_HOME/relayhall/connector` custody + `systemd --user` registration, native `osascript` / `notify-send` alerts, 5-platform `pairing` (`windows-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), and reproducible `python-build-standalone` bundle builds with POSIX permission preservation.
- **Hermes Harness Integration (`cf90c166`)**: Added `--harness hermes` setup/MCP YAML block management, isolated per-run `HERMES_HOME` unattended ring runs (`hermes chat -q --source tool-task-<taskId>`), read-only `HermesCollector` SQLite session telemetry, and `relayhall connector doctor` diagnostics.
- **Workflow Runner Contract & Reference Semaphore Runner (`7ad3f3f0`)**: Published `docs/workflow-runner-contract.md`, aligned harness support documentation, and hardened `examples/semaphore-runner` blueprint enum binding, `pack.secretOnce` emission, and claimant verification parity.
- **Direct `/connectors/client/` Nginx Proxy Fix (`3b610871`)**: Added `location ^~ /connectors/client/` in `frontend/nginx.conf` (`gzip off;`, origin headers, 300s timeouts) so client `/connectors/client/...` bundle and served-set fetches route cleanly to the backend without `/api`.

## [v1.0.0-beta.268] — 2026-12-13

### Wave 1 UI Coherence, Worker Rename, Default Criteria, Bundle Signing, and PR 9 Integration

- **Worker Rename, 1-Click Claim & Role Card Borders (`93086741`)**: Renamed user-facing task worker labels to `Worker` across tasks/filters/timeline while preserving wire compatibility, enabled 1-click Task claim when `autoStart=false` for eligible owners/connectors, and added crisp solid outer frames vs dashed inner dividers on Role Cards.
- **Kanban FilterBar Sort, Group by Person & Hierarchical Worker Picker (`88ed0d78`)**: Added server-backed `Sort tasks by` (`Time added`, `Recent activity`, `Priority`, `Project`) + ascending/descending toggle, `Group by person` column sections rolling connectors/agents under owning humans, and searchable `IdentityPicker` (`owner_subtree` recursion).
- **Map Aggregate Tile Coherence (`6c3afaf2`)**: Split active vs in-review task counts, aligned the `stuck` state tile, and included archived finished tasks in `Done`.
- **Details Expanded Masonry & Sticky Timeline Header (`96eb5f87`)**: Restored expanded Details masonry packing and aligned Column 3 sticky Timeline date headers.
- **Stats Stacked Area Chart Fix (`b4748ca1`)**: Prevented zero-value stacked area series from overdrawing active strokes and dots.
- **Built-in Default Success Criteria & End-to-End Doorbells (`f4c8c785`)**: Synthesized default baseline success criteria when custom criteria are absent and enabled connector-agnostic Verifier dispatch + RingBell / HMAC-SHA256 webhook role doorbells.
- **Connector Publisher Signing & Bundle Distribution (`1ebfc8f6`)**: Added offline Ed25519 publisher key tooling, reproducible signed `windows-x64` bundle manifest generation (`scripts/setup-connector-distribution.py`), and server distribution checks (`check-server`).
- **PR 9 Integration (`a18597ed`)**: Integrated `origin/codex/pr9-internal` Copilot OTLP metrics/spans, opt-in `--all-signals` relay, signed pairing trust-root propagation, Knowledge processing overview, and Appearance upload/runtime/favicon fixes.

## [v1.0.0-beta.267] — 2026-12-13

### Credential Expiry & Stale Alerts, Unified Dispatch/Review Coherence, CLI & UI Parity

- **Credential Expiry & Stale Connector Alerts (`125fbef7`, Migration `243`)**: Added fail-closed `ConnectorAlertsService` (`RELAYHALL_EXPIRY_STALE_ALERTS_ENABLED=false` default), 7-day expiry warnings and 30-day expired grace on non-held connectors/agents, 24-hour stale telemetry alerts after prior success, owner-only `PATCH /principals/me/connectors/:id/alerts` mute toggle, Action Center/Bell surfacing, and advisory-locked ID-only webhooks.
- **Task Shepherd & Report Reference Cleanup (`TaskShepherdRecoveryService`)**: Updated `verifyReportOnTask` to query live `task_references` (`kind = 'report'`, `target_id = r.id`, `unlinked_at IS NULL`) and `r.deleted_at IS NULL`, with live PG16 regression coverage (`test:shepherd-refs`).
- **Unified Review/Shepherd Coherence & Connector-Agnostic Dispatch (Migration `253`)**: Eliminated contradictory `In Progress: no recent activity` banners during active work, deduplicated Shepherd attempt counters (`showCounts`), added neutral/recovery/danger semantic card borders, and generalized Verifier dispatch & Shepherd recovery to any eligible non-held connector (`task_role_profiles` / `scope_default_role_profiles`) while preserving human-only routing.
- **Core Docker Image Retention Tooling (`0ce4c73a`)**: Added dry-run-default `scripts/core-image-retention.py` (retains latest 3 complete Core pairs + 7-day window + rollback/pinned/running/shared-alias protections; zero automatic deletion or timers) and test coverage (`scripts/test-core-image-retention.py`).
- **RelayHall CLI Telemetry Backfill Hardening (`90fdd2c7`)**: Enforced HTTPS/loopback destination checks (`SSLKEYLOGFILE` guard), binding authority pinning, ordered receipt custody verification (`rhraw/1`), and strict ambiguous-usage rejection in `cli/relayhall_telemetry_backfill.py`.
- **Task Detail Column 3 Timeline Sticky Header**: Unified Column 3 (`Timeline`) header styling, `--col-pad-x` padding, and responsive `@media (min-width: 1280px)` sticky surface alignment with the Details and Work columns.

## [v1.0.0-beta.266] — 2026-12-13

### QA Fix-Forwards & Task Session Coherence

- **Task Verify Dispatch (`RELAYHAL-83`)**: Aligned `TaskVerifyDispatchService` queries with the live `task_references` and `connector_holds` schema, resolved dynamic subtask scope selection in `VerifyDispatchPanel.tsx`, and added live PG16 regression coverage (`verifyDispatch89b72105Live.test.ts`, zero schema migrations).
- **Task Detail Status & Recovery (`89ce8441`, `RELAYHAL-80`)**: Aligned Task Detail work chip, stalled header notices, and `TaskAgentSessionsPanel` notes with active `envelope_correlation` reporter telemetry in `taskWorkState.ts`, and formatted review/Shepherd remaining attempt counters as `used / limit (remaining remaining)`.
- **Stats Tables & Reporting Sources (`RELAYHAL-82`, `RELAYHAL-81`)**: Added `telemetry-table` spacing and numeric alignment across Stats Usage & Cost and Pricing Catalogue tables, and enabled metadata wrapping on Sessions Reporting Sources tiles so device readiness labels render unclipped at desktop and mobile widths.

## [v1.0.0-beta.265] — 2026-12-13

### Knowledge Board Statistics & Verification Parity

- Repaired Knowledge Board statistics JIT/scan behavior in `KnowledgeBoardStatistics.ts` (`knowledgeContentStatistics.test.ts`).
- Repaired live parity tests and fixtures across `toolsPageV16Live.test.ts`, `detailFieldLeaksLive.test.ts`, `listPointParityObjectsLive.test.ts`, and `mintCeilingParityLive.test.ts` (zero schema migrations).

## [v1.0.0-beta.264] — 2026-12-13

### Usage Analytics & Model Pricing

- Added model usage, inference duration breakdown, historical cost attribution, and editable model pricing catalogue (`250_model_pricing_and_usage_attribution.sql`), with Stats Usage Cost and Pricing tabs.

### Task Verification Dispatch

- Added independent background Task and isolated subtask verification dispatch (`251_task_verify_dispatch.sql`), caller standing and bucket isolation (`verify-buckets`), stale-evidence hash checks, and owner human verdict boundaries.

### Action Center Reconciliation

- Added Action Center backlog reconciliation, snapshot/verify workflow, and per-project opt-in staged rollout preview and policy controls (`252_action_queue_reconciliation.sql`).

## [v1.0.0-beta.263] — 2026-12-13

### Tasks, Review Controls & Shepherd Recovery

- Added Stuck Task explanation, atomic review rework charging, and bounded human rework extension (`247_task_review_controls.sql`), including Verifier approve/request-changes controls on Task detail.
- Added bounded Claude Code Shepherd recovery (up to three automated recovery attempts before human escalation, `248_task_shepherd_recovery.sql`), pre-resume availability confirmation for `access_missing` / `device_offline` blockers, and unseen escalation routing in Action Center.

### Connectors & Device Routing

- Added per-account and per-organization connector device binding inventory across Setup, Registry, Assignment, and Sessions (`249_connector_device_bindings.sql`), separate reporting freshness vs launch readiness, fail-closed device routing without name-based failover, and owner-session device lifecycle controls.

## [v1.0.0-beta.262] — 2026-12-13

### Agent Sessions & Task Linkage

- Added verified cross-channel session linkage (`245_session_cross_channel_links.sql`), `POST /api/telemetry/session-links` (strictly Account, Organization, and Connector matched), `POST /api/telemetry/session-links/:id/revoke`, and prospective link details placed below the bounded session timeline so session context remains height-bounded.

### Knowledge & Board Publication

- Added the Board-to-RelayBrain v2 publication pilot schema and admission control (`246_board_publication_pilot.sql`, inactive `off` by default on all existing deployments), current-reader object release checks, non-bypassable revocation ledger, and administrator step-up rollback routes.

### Windows Connector

- Added the Windows connector launch contract (`docs/WINDOWS-CONNECTOR-LAUNCH-CONTRACT.md`), signed loopback webhook receiver and wake/catch-up deduplication, provider capability contract (`relayhall connector matrix --json`), bundle rollback (`rollback`), and distribution trust preflight (`trust-check`).

## [v1.0.0-beta.261] — 2026-12-13

### Agent Sessions

- Selected sessions keep the active row, compact usage summary and event column headings visible while only the event timeline scrolls vertically in both inline and expanded views, reserving event viewport space even when many model labels are shown.

### Knowledge

- Replaced the literal orphan type filter with a server-filtered connectivity list and paginated unlinked-items breakdown that pairs reader-scoped counts with matching items, explains self-links, dangling references, access filtering and aggregate reasons, and separates Board indexing, Board-to-RelayBrain publication, document processing and graph connectivity.
- Added an accessible Reset view control on the Knowledge Graph tab to return to the initial Stage 1 cluster overview, zoom, pan and filters.

### Administration, Skills & Connections

- Fixed Clear Custom CSS audit action formatting in Enterprise Appearance so clearing custom CSS succeeds after step-up verification and appends cleanly to Version History.
- Surfaced Skill draft validation failures inline near Save immutable draft and scrolled/focused the live validation alert so failed drafts cannot appear saved.
- Applied saved Plugin settings changes immediately across the live plugin bridge without requiring a page reload.
- Allowed human connector owners to save device settings on their own connectors via `PATCH /principals/me/connectors/:id/device` while preserving owner-only and session-only enforcement.

## [v1.0.0-beta.260] — 2026-12-13

### Agent Sessions

- Expanded sessions can show positive token subtotals from the session itself when detailed usage is unavailable. Missing measurements stay unknown. The detail view distinguishes partial counts, events without token measurements and an empty event history.
- Each Retry usage button names its reporting channel for screen readers.
- Session lists and details now match fully specified sessions directly when looking up usage. This reduces repeated reads on busy reporting sources. A lookup can still reach its time limit.

## [v1.0.0-beta.259] — 2026-12-12

### Knowledge

- If an incomplete search returns no results and the RelayHall Board answered in full, you can choose an eligible word from your query and search the Board alone. This retry keeps your submitted filters and runs only when you request it.

### Agent Sessions

- Select a reporting source to see reported models and token counts. When a native channel's summary is missing, RelayHall checks access for each batch as it reads the last seven days of retained events. These reads have limits. New reports or retention changes during the read can affect totals. Missing measurements and unfinished totals stay unavailable. Board calls alone provide no model or token counts.

## [v1.0.0-beta.258] — 2026-12-12

### Dashboard

- Find connectors, models, harnesses, projects and actions by typing in the Stats filters.
- Agent Sessions shows reported models and token usage and explains when telemetry is partial or missing.

## [v1.0.0-beta.257] — 2026-12-12

### Action Center and agent sessions

- A connector alert returns to unread when another assignment needs adjustment, even if the connector version and the number of affected assignments stay the same. Removing an assignment alone keeps the alert read.
- Action Center reuses drift calculations for unchanged assignments and rechecks access on each request.
- On narrow screens, long session labels now shorten before the State column. The disclosure arrow and status indicator remain accessible in the inline and expanded tables.
- Migration 244 adds a private, optional membership snapshot to adjustment read marks. Existing marks for those alerts may appear unread once. Other alert types are unchanged.

## [v1.0.0-beta.256] — 2026-12-12

### VS Code connector onboarding and Copilot metrics (no SQL migrations)

- Pairing prompts check the signed client distribution before installation and explain how to opt in to telemetry. The setup response distinguishes optional reporting from reporting disabled by policy.
- The connector can forward Copilot metrics over a local relay while keeping the board credential in protected storage. The receiver recognises both stock Copilot service names under the declared VS Code product and explains when a token histogram requires DELTA temporality.
- Client distribution status lists missing signing and publisher keys and unavailable platform bundles.

## [v1.0.0-beta.255] — 2026-12-09

### Map 2-Tier Activity Glow (`3ca8260b`) and Task Detail Relations & Expanded Details Grid (`49a50d06`) (0 SQL migrations)

- Map 2-Tier Activity Glow with Smart Focus & Timeouts (`3783f636` <- `bc73dd21`, plus `b8d2743f` test alignment): adds `lastTaskActivityAt` and viewer-scoped `isFocusedTask` to `SessionTaskLinkService` (`3s` handoff window, `540s` stale nudge preserved), separates Tier-1 emerald live working glow (`5m`) from Tier-2 cyan `api-write` (`2.5m` / `60s` on `completed`) and softer `api-read` (`60s`) across `TaskCard` and far-zoom `.map-tile--shape` (including `review`), aligns card pill dots, and registers all glow selectors in `mapLegend.ts` / `mapLegendCascade.ts`.
- Task Detail Relations & Expanded Details Grid (`8ecdfa0f` <- `71b85e6f`): excludes duplicate `kind: 'report'` entries from `Relations -> References`, folds `> 3` non-report references behind `Show all N references` / `Show fewer references`, and replaces multi-column layout in expanded Details view with a balanced responsive CSS Grid (`span 2` wide Relations card and reference sub-grid at `>= 1280px`).
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.254` → `1.0.0-beta.255`. Zero SQL migrations (`ledger` unchanged at `223`).

## [v1.0.0-beta.254] — 2026-12-09

### Knowledge Graph `Find links` & MOC Priority, Task Batch Idempotency (`E1546` M2 / Migration `242`), and `stored-only:*` Document Digestion State

- Knowledge Graph MOC Priority, `Find links`, & Clean Bridge Inspector (`05c053bf` <- `5ec77f32`): loads all green `note-moc` hub notes first in cluster expansions, chunks pairwise `loadGraphEdges` + 1-hop `loadGraphLinks` on `"Find links"` with explicit status banners, strips raw UUIDs from compartment subtitles, and compacts the cross-project bridge card.
- Task Batch Idempotency & Partial Resumption (`E1546` M2, `41ebc45e` <- `323dca7c`): adds Migration `242_task_batch_idempotency.sql` admitting `'task.batch.patch'` into `operation_idempotency_records` policy/scope `CHECK` constraints (`schema_migrations` ledger `222` -> `223`) and supports keyed idempotent replay / partial resumption on `PATCH /tasks/batch`.
- Document Digestion `stored-only:<reason>` Acceptance (`cd164ede` <- `14519c61`): accepts `stored-only:*` `digestion_state` values in document status checks, plus shared-DB baseline delta isolation (`6d9a962e`) in `knowledgeBoardOverviewLive.test.ts`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.253` → `1.0.0-beta.254`.

## [v1.0.0-beta.253] — 2026-12-09

### Knowledge Board Overview (`E1549` Slice 2), Approval Diff UX, CLI Audio Routing, Descriptor Digestion Parity (`E1544`), and Migration `241` (`E1546` M1)

- Knowledge Board Overview & `All sources` Default (`E1549` Slice 2, `f3ce2d6f` <- `ce190068`, plus integration fixes `cc9721d8`, `2455bae8`, `ba76fffe`): replaces the legacy `Overview` tab stub with live board metrics (`tasks_by_state`, `projects_total`, `agents_total`, `stale_reviews_count`, `recent_completions_7d`), defaults the content statistics scope to `All sources`, wraps overview tables in `<ScrollTable>`, and wires `knowledgeBoardOverviewLive` + parity/census gates.
- Approval Review Diff UX Redesign (`41ba3b3e` <- `a5df85c7`): introduces pastel diff status chips, `Changed only` / `All` Relationships toggle, sorted diff entries, and improved review card caption padding.
- CLI Large Audio/Video Upload Routing (`db5a0fdc` <- `4e669fd8`): routes audio and video uploads >= 1 byte in `cli/relayhall` through `/knowledge-writes/media/propose`.
- Core Descriptor Digestion Alignment (`E1544`, `b2442cdb` <- `6764fcc5`): supports optional `ocrProvider`, `visionProvider`, and `visionModel` fields on service descriptors.
- Database Migration `241` (`E1546` M1, `979bf57a` <- `e5235dbb`): drops unused `notification_reads` and `journal_run_notifications` tables while keeping all 5 live notification tables intact (`schema_migrations` ledger `221` -> `222`).
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.252` → `1.0.0-beta.253`.

## [v1.0.0-beta.252] — 2026-12-09

### Knowledge Overview Redesign (`E1549` Slice 1), Execution Choices Preflight (`E1543`), Blueprint Owner Display (`RELAYHAL-56`), and Digestion Schema Parity (`E1542`) (0 SQL migrations)

- Knowledge Overview Redesign & Shared Responsive `KpiGrid` (`E1549` Slice 1, `39873c7d` <- `48035831`): replaces bespoke overview grids with shared `<KpiGrid>` / `OverviewKpiItem`, cleans up `KnowledgeOverviewGrowthCard`, and preserves 3-theme + `390px` mobile zero-overflow parity.
- Execution Choices Preflight (`E1543`, `933cf65d` <- `98bc159d`): adds `GET /api/services/execution-choices/settings/preflight`, plain-language Services UI disclosure, and `cli/relayhall` `--preflight` support (`connector_selectability_enforced` / `execution_choices_enforced` remain `false`).
- Blueprint Non-Admin Owner Display (`RELAYHAL-56`, `e985e343` <- `77130579`): resolves `ownerDisplayName` / `ownerKind` (including `group` principal join) for blueprint readers and replaces short UUID fallback with `'Owner undisclosed'`, plus `4654f0ae` BE census registrations.
- Lifecycle State Digest Schema Parity (`E1542`, `639ca19d` <- `22f5c552`): aligns `scripts/lifecycle-state-digest.py` with `serviceDescriptor` digestion schema.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.251` → `1.0.0-beta.252`. Zero SQL migrations (`ledger` unchanged at `221`).

## [v1.0.0-beta.251] — 2026-12-09

### Core Orb Branding (`56a1a803` / `E1534`, Migration `240`), Plugin Gesture Re-Arm & `V-200` Lock Order (`2087607`), and Secondary Toggle / Wizard UX (`22090d76`, `008d6ef1`) (`1` SQL migration)

- Core Orb Branding & Migration `240` (`56a1a803` / `E1534`, `b650ebf8` <- `1e90c125`, `2edce381`, `7dc1a2a4`, `ffc8eeff`): adds `backend/src/migrations/240_appearance_orb_branding.sql` (`appearances.orb_branding jsonb NOT NULL DEFAULT '{}'`), `parseOrbBranding` / `parsePureGeometryOrbSvg` validation (`AppearanceEnterprise.ts`, `AppearanceService.ts`), `GET /api/plugins/:name/bridge` `appearance.orbBranding` payload (`routes/pluginHost.ts`), `bumpPollCacheGenerations` (`appearanceAdmin.ts`), `AppearanceOrbCard.tsx` (`#orb-branding` under `Administration -> Appearance -> Standard`), `pluginBridge.ts` `relayhall:appearance-updated` refresh, and `/admin/appearance#orb-branding` link in `PluginSettingsPage.tsx`.
- Active Secondary Toggle Highlight & Wizard Bootstrap Default (`22090d76`, `008d6ef1`, `be22ea2c` <- `8d37ca82`): adds token-only `.btn-secondary[aria-expanded="true"]` / `[aria-pressed="true"]` styling in `Button.css` and defaults `PairingSetupPane` `activeOption` to `'bootstrap'` when `!data.platform`.
- Plugin Frame Trusted Gesture Re-Arm, Sidebar Query Close & `V-200` Lock Order (`2087607`, `2fa9cc2c` <- `012d7d3a`): re-arms `attachPluginOpen` only on `event.isTrusted` same-origin iframe gestures while preserving `hostActivationActive()`, includes `location.search` in `Sidebar.tsx` mobile close, and acquires `principals ... FOR NO KEY UPDATE` before `quotaResolver.limit(..., 'run_daily')` in `WarrantService.ts`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.250` → `1.0.0-beta.251`. `1` additive SQL migration (`240_appearance_orb_branding.sql`, `ledger` `220` → `221`).

## [v1.0.0-beta.250] — 2026-12-09

### Batch Task Unarchive MCP & `PATCH /tasks/batch` Read-Back (`2bc7b303`), OL-2c/OL-3 & Redirect Credential Hardening (`2087603`, `2087616`), and Drill Coverage (`9b761f09`, `2085333`) (0 SQL migrations)

- `PATCH /tasks/batch` Post-Commit Read-Back & CLI `batch-update` (`2bc7b303` Gap B, `6fccfa8f` <- `1020341ba`): adds `batchUpdateSnapshot` / `batchUpdateReadBack` (`TaskManagerDB.ts`, `tasksBatch.ts`), shared `_report_read_back` + `relayhall batch-update` in `cli/relayhall` (routed through `safe_urlopen`), OpenAPI/`docs/api.md`, `tasksBatchReadBack.test.ts`, `cli/test_batch_update.py`, and live PG16 `taskProjectTargetAuthorization.test.ts` assertions.
- Bulk Task Unarchive MCP Parity (`2bc7b303` Gap C, `6af3914d` <- `72d12961`): adds `relayhall_task_unarchive_bulk` (`backend/src/mcp/registry.ts`, `toolHumanMetadata.ts`, `docs/mcp.md`, `docs/cli.md`) sharing `parseBulkTaskIdsRequest`, updating `c4McpPostureGate.test.ts`, `idempotencyContract.test.ts` (`REQUIRED` `21`), `taskBulkArchiveRetryLive.test.ts`, and `cli/test_contract_parity.py`.
- Map-Plane Drill `--describe` & `taskAnalyzer` Append Mutation Control (`9b761f09`, `2085333`, `bf744985` <- `74e7e423`): adds `--describe` mode to `test-map-plane-mutations.py` and adds `task-analyzer-subtask-append-mutations.py`.
- Cross-Origin Redirect Credential Strip & `2087616` Drift Parity (`cs4`, `2087616` OL-3 `V-208`, `dc3d705a` <- `e570b932`): strips `Authorization` on cross-host HTTP redirects in `cli/relayhall` (`test_redirect_auth_strip.py`) and tightens drift metadata/live checks.
- OL-2c Blueprint Drift Parity & Ref Cap Warning (`2087603` `V-199`, `f961c96e` <- `85762d4e`): aligns document drift validation parity, wording, and `>100` ref cap warning.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.249` → `1.0.0-beta.250`. Zero SQL migrations (`ledger` unchanged at `220`).

## [v1.0.0-beta.249] — 2026-12-09

### Publish Residue Gate Hardening (`a620485a`) and WCAG / 390px Mobile Polish (`ServicesPage`, `AffectedAssignmentsPanel`, `MyRequests`, `KnowledgeRepositoriesTab`) (0 SQL migrations)

- Publish Residue Deployment-Pattern Guard (`ag/publish-residue-require-a620485a`, `b8c259dc` <- `94af0d1c`, `9b761f09` / `a620485a`): adds `--require-deployment-patterns` to `scripts/check-public-residue.py` (failing closed exit `2` when unconfigured), enforces it on `MODE=push` and `--initial-bundle` in `scripts/publish-to-github.sh` (forwarding repo-root `.residue-patterns.local.json`), and updates `docs/publishing.md`, `test-public-residue-gate.py`, and `test-publish-gate.sh`.
- Admin Services, Affected Assignments & My Requests WCAG / 390px Polish (`ag/ui-a11y-polish-beta249-20261209`, `c182aca6` <- `f162ef2e3`, `aa3f2a58`, `OL-3`): adds `useFocusTrap` + focus restore and `.pdd-file-label:focus-within` ring in `PublishDescriptorDialog`, per-service `ariaControls`/`ariaDescribedBy` in `PublishedServiceDescriptorsPanel`, `390px` `min-width: 0` blowout guards across admin/gateway CSS, `AffectedAssignmentsPanel` `Show more` loading deduplication + `useId()` + `390px` remap stacking, and `MyRequests` per-row Approvals `aria-label`, `<HelpTip>` on `Needs someone else`, and `ariaDisabled` submit focus retention.
- Knowledge Repositories Tab 390px Polish (`ag/codemap-repo-mobile-beta249-20261209`, `5aa445cd` <- `1fd1b861c`): updates `KnowledgeRepositoriesTab.css` (`.codemap-repo-grid`, `min-width: 0`, `.codemap-explorer-output` `overflow-x: auto`) and `KnowledgeRepositoriesTab.tsx:800` with `KnowledgePage.tabs.test.tsx` coverage.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.248` → `1.0.0-beta.249`. Zero SQL migrations (`ledger` unchanged at `220`).

## [v1.0.0-beta.248] — 2026-12-09

### Convenience Dashboard Route Aliases and GroupChangeTargets Live/Mutation & CI Docs Parity (`9b761f09`, `P-2237`) (0 SQL migrations)

- Dashboard Root Route Aliases (`ag/route-aliases-beta248-20261209`, `5f093ead` <- `b13db121b`): adds unambiguous root-level `<SettingsRouteAlias>` redirects in `frontend/src/config/settingsRouteAliases.ts` (`/connections` -> `/settings/connections`, `/services` -> `/admin/services`, `/agents` -> `/settings/agents`), preserving query strings, fragments, and shell scope guards.
- GroupChangeTargets Live/Mutation Coverage & CI/Task-Orchestration Docs Parity (`ag/p2237-docs-and-group-live-20261209`, `ed97f321` <- `a38c8df69`, `9b761f09` / `P-2237`): adds `5` live PG16 stale/apply tests (`M7`, `L5`, `L6`, `P4`, `S9` `removeAsRoot` `managerOnly: true`) in `changeRequestGroupTargetsLive.test.ts` + `5` strict `GROUP_CONTROLS` (`45` total) in `scripts/change-request-target-mutations.py`, and aligns `docs/ci.md` (`3` tiers / `6` workflows / `16` `ci-drills` jobs / `292` gate steps) and `docs/task-orchestration.md`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.247` → `1.0.0-beta.248`. Zero SQL migrations (`ledger` unchanged at `220`).

## [v1.0.0-beta.247] — 2026-12-09

### OL-1 Options History UI (`e8abb985`), Native Review Busy Retry (`d1ada2af`), GroupChangeTargets Unit Suite (`P-2237`), and CI Timer/Doc/Drill Leftovers (`9b761f09`, `P-2202`) (0 SQL migrations)

- Descriptor Options History & Diff UI (`ag/e8abb985-options-history-ui-20261209`, `9e38e3ce` <- `204fe0001`, `e8abb985` / `OL-1` `P-3842`): adds lazy `DescriptorOptionsHistoryPanel` calling `GET /services/:id/descriptor/history` and `/diff` on `MyConnectionsPage` (`Advanced`) and `PublishedServiceDescriptorsPanel` (`Admin -> Services`), with withdrawn/all/offered filtering, version timeline, and diff viewer.
- Native Review Reference-Busy Retry (`ag/native-review-busy-retry-20261209`, `f4b17702` <- `a47a04429`, `d1ada2af` / `9b761f09`): shares `retryOnReferenceBusy<T>` from `TaskReviewAttemptService.ts`, wraps `NativeReviewService.act` verdict transactions against transient `ASSIGNMENT_REFERENCE_BUSY` contention, and updates `scripts/access-request-mutations.py` drill anchor (`64e9763a`).
- GroupChangeTargets Fast-Tier Coverage (`ag/p2237-group-change-targets-unit-20261209`, `bdc8f876` <- `650b76a81`, `9b761f09` / `P-2237`): adds `backend/src/__tests__/groupChangeTargets.test.ts` (`18/18` fast-tier tests across `resolveGroupFiling`, `groupStaleReason`, `applyGroupTarget`, and `revertGroupRow`) plus doc-comment syncs (`a1fdca2e`).
- Live Lock/Lease CI Timing Slack & Task-Orchestration QA Wording (`ag/p2202-timers-and-task-orch-doc-20261209`, `0f5fd4ab` <- `d6388ac79`, `9b761f09` / `P-2202`): adds CI timing slack in `taskReadLockLive.test.ts` and `mcpLeaseClaimLive.test.ts` and aligns `docs/task-orchestration.md` QA role separation (`E653` / `E1537`).
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.246` → `1.0.0-beta.247`. Zero SQL migrations (`ledger` unchanged at `220`).

## [v1.0.0-beta.246] — 2026-12-09

### K8s Phase 2 (`eeb383da`), Bulk-Unarchive ReadBack & CLI Guard (`2085113`), Graph Space Kind Parity (`56688033`), Knowledge Error Retry (`2085695`), and CI/Revert/Timeline Leftovers (`9b761f09`, `P-2140`) (0 SQL migrations)

- Kubernetes Phase 2 Helm & Network Contracts (`ag/eeb383da-k8s-phase2-helm-rb-20261209`, `e1c5c463` <- `89f25162`): aligns Core Helm chart DB/realtime env contracts, opt-in remote values (`[C11]`), HPA/PDB/NetworkPolicy toggles, and runbook (`docs/k8s.md`).
- Bulk-Unarchive Read-Back Parity, Client Retry & Exact CLI `--test` Guard (`ag/f9-bulk-unarchive-readback-20261209`, `10b9e9c2` <- `a1b0df7111`, `2085113`): returns authoritative `readBack` parity across BE/CLI/FE, wires bounded client retry on bulk unarchive, and enforces exact `--test` argument checking in `cli/relayhall`.
- Knowledge Graph Stage 1 Space Kind Filter & Error Recovery (`ag/56688033-graph-cluster-kinds-20261209`, `64457e4f` <- `f8d9d609da`; `ag/1fd5de08-2085695-line1-leftovers-20261209`, `0968acb0` <- `e7701e4dc`): exposes `group` and `repository` in Stage 1 Graph `Space` kind filter (`56688033`), maps transient `AUTHORIZATION_UNAVAILABLE` (`503`) cleanly while preserving non-retryable `400`/`422`, adds `KnowledgePage` snapshot `Retry`, and updates KF parity inventory (`0eec6bf3` <- `d4666d87`, `docs/knowledge-search.md`, `docs/api.md`, `docs/cli.md`).
- Expiry Sweep FIFO, Shard Weights, Wake Cursor & CI Preconditions (`ag/ci-machinery-leftovers-9b761f09`, `573b9478` <- `7955b924`, `2b69bda4` <- `ed74ec62`; `ag/e394-fresh-db-docs-limit-20261209`, `950d92c8` <- `3a38a031`): drains expired approval grants FIFO (`ORDER BY g.expires_at, g.id LIMIT 500`, `MAX_GRANT_BATCHES = 10`) in `ChangeRevertService.ts` (`P-2140`), ratchets CI shard weights, documents wake cursor invariants + `lifecycle-scheduler-append-mutations.py` drill, enforces non-null `TimelineService` `LIMIT`, and documents Fresh DB preconditions in `docs/ci.md`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.245` → `1.0.0-beta.246`. Zero SQL migrations (`ledger` unchanged at `220`).

## [v1.0.0-beta.245] — 2026-12-09

### Knowledge Overview v3 Parity (`011b4b0e`), Hardening Union (Wave 1–6, `a4ee4a62`, `da3419ee`, `008d6ef1`, `f2`, `bbe9254e`), K8s Phase 1 (`eeb383da`), and Design/Benchmark Suite (0 SQL migrations)

- Knowledge Overview v3 Parity (`ag/67d069c5-stats-v3-parity-20261209`, `011b4b0e` / `a7042969`): aligns `KnowledgeContentStatistics.ts` and `knowledgeContentStatistics.ts` (`OWN_TIER_KEYS`/`ESTATE_TIER_KEYS` `'repositories'`/`'other'`, `COMPARTMENT_KIND_SET` `'group'`/`'repository'`, dotted/mixed-case `SLUG_RE`, nullable `vectors.projectionsCount`) and FE `normalizeGrowthSeries` + tier bars with RelayBrain `46034d41` `stats_version: 3` live `own` and `estate` payloads.
- Security, Authz, DB & Deploy Hardening (`dfb0379b..94d72a7c`, `5a75f060`, `acfe6ab4`, `e7bd0e40`, `598e57a8`, `70acdc4f`, `f641f02d`, `88b5608a`): closes `V-201 N1-N3`, mint approval oracle (`7d42837f`), `ProjectStatsService` isolation (`5c0d309d`), SCIM/SSO/blueprint capture bounds, `W4`/`W5` backup ordering & install safety, D11 DB/gateway & error-log hygiene, `V-186` per-role warrants, `GET /connectors/:id/pairing/:reservationId` scope registration, and `ConnectorPairingService.getReservation` authority census.
- Kubernetes Phase 1 & Multi-Replica Smoke (`d087908e`, `bcc68c3a`): adds 2-process PG16 `LISTEN/NOTIFY` & advisory-lock smoke coverage plus Helm `NetworkPolicy`, opt-in Ingress, non-automount `ServiceAccount`, and hardened `securityContext`.
- UX, A11y, Map, Pairing & CLI Parity (`c50c12e0`, `08875052`, `80fc7704..4c63f1dd`, `682d7925..97b290a2`, `ac8d4464`): ships `008d6ef1` `V-209`/`V-218`/`V-220` reservation & Windows custody polish, `da3419ee` map/legend/Archived-vs-ToDo/72ch/theme polish, `f2-c07f9402` Ownership Explorer hygiene, `1fd5de08` large-graph benchmark, `dv-walk` & 7-status walkthroughs, `RM-1`/`KA-2`/`KA-4` leftovers, and `testTimeout` census declarations.
- Designs (`e9dd0d83`, `48f29a44`, `8e622f71`): adds F6 credential-expiry/stale-connector alerts, F9 MCP-backed CLI/SSH gateway + E23 Knowledge post-sort/filter, and F7 V-200/E110 liveness design specs.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.244` → `1.0.0-beta.245`. Zero SQL migrations (`ledger` unchanged at `220`).

## [v1.0.0-beta.244] — 2026-12-09

### Enterprise Branding & Appearance v2 (`56a1a803`), Knowledge Overview v2 (`67d069c5`), and Knowledge Graph 2-Stage Drill-Down (`56688033`) (Migration 239)

- Enterprise Branding & Appearance v2 (`ag/e1534-enterprise-appearance-20261208`, `95799fe7`, `56a1a803` / `E1534`): adds Standard tokens/fonts/sidebar footer branding + Advanced Custom CSS & host-gated Custom JS (`AppearanceEnterprise.ts`, `AppearanceTokensCard.tsx`, `AppearanceAdvancedTab.tsx`, `appearanceRuntime.ts`, `appearanceAdmin.ts`, `Sidebar.tsx`), backed by idempotent migration `239_appearance_v2_enterprise.sql` (`sha256: f9497e289c1cdf139d3046756dd5ac9b922c74af1a9b6ff3d27138d7fc06bd3c`).
- Knowledge Overview Dashboard v2 (`ag/e1526-overview-v2-20261208`, `52c55bc4`, `67d069c5` / `E1526`): adds native metrics parity, source diagnostics, and time-series node growth chart (`KnowledgeContentStatistics.ts`, `KnowledgeOverviewGrowthCard.tsx`, `KnowledgeOverviewTab.tsx`).
- Knowledge Graph Hierarchical 2-Stage Drill-Down (`ag/e1526-graph-drilldown-20261208`, `e1bdaef7`, `56688033` / `E1526` `Q9`): adds progressive >60-cluster paging/drill-down (`KnowledgeNotesListExecutor.ts`, `KnowledgeVaultGraphTab.tsx`, `knowledgeGraph.ts`) with clean fallback on pre-0036 RelayBrain connectors.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.243` → `1.0.0-beta.244`. SQL migration `239_appearance_v2_enterprise.sql` (`ledger` `219` → `220`).

## [v1.0.0-beta.243] — 2026-12-09

### OL-5 Refresh (`e8abb985`), CodeMap RM-5 (`e0a8eec2`), Publish Descriptor (`1abadb70`), Sessions Toolbar (`d841d490`), K8s Phase 0 (`eeb383da`), CI Hardening (`Wave 5`, `9b761f09`, `7ad3f3f0`) (0 SQL migrations)

- OL-5 Refresh & Client Updated Notice (`ag/e8abb985-ol5-refresh-20261208`, `85e5955e`, `e8abb985`): adds `Refresh options now` (`ConnectorClientStateService.ts` + `MyConnectionsPage.tsx`), `client_updated` owner timeline event (`TimelineService.ts`, `timeline.ts`), and `connectorClientStateLive.test.ts` coverage.
- CodeMap RM-5 Dashboard, MCP, CLI & Skill (`ag/e0a8eec2-codemap-rm5-20261208`, `64466edb`, `e0a8eec2`): adds `KnowledgeRepositoriesTab.tsx`, `AdminForgePage.tsx`, `relayhall` CLI & MCP code-map repository tools (`toolHumanMetadata.ts`, `registry.ts`), `skills/relayhall-code-map/SKILL.md`, `docs/cli.md`, and `docs/mcp.md` (default-OFF until enabled).
- Full-Tier Slow-Runner Deadlines (`ag/ci-full-toster-timeout-9b761f09-20261208`, `c8ed4d88`, `9b761f09`): updates `live_gates_a`/`live_gates_b` timeouts in `.gitea/workflows/ci-full.yml` and `.github/workflows/ci-full.yml`.
- In-UI Publish Descriptor Dialog (`ag/e1524-ui-publish-descriptor-20261208`, `a955f85c`, `1abadb70` / `E1524`): adds 3-step `PublishDescriptorDialog` (`dry-run diff`, impact, warnings, lifecycle pin) and `PublishedServiceDescriptorsPanel` in `ServicesPage.tsx` with `PublishDescriptorDialog.test.tsx`.
- Kubernetes Phase 0 Chart & DB Bounds (`ag/eeb383da-k8s-phase0-20261208`, `1126572b`, `eeb383da`): adds bounded `DB_POOL_MAX`, alarm advisory lock (`db/connection.ts`, `server.ts`), and `deployment/k8s/` Helm chart templates.
- Public Beta CI Hardening (`ag/wave5-public-beta-gates-20261208`, `b562a2ea`, `Wave 5`): adds `check-connector-signatures.py` and `test-blueprints-examples-budget.py` to `ci.yml`, cleans `ci-drills.yml`, and updates `scripts/ci-gate-steps.txt`.
- Agent Sessions Filter Toolbar (`ag/d841d490-sessions-filters-20261208`, `93cc26ba`, `d841d490`): consolidates `SessionsPage.tsx` search/filter/sort/group/channels/Key popover into a structured toolbar aligned to `16px` icon grid.
- Invoker Disclosure Leftovers & CI Drill (`ag/7ad3f3f0-2087636-20261208`, `7f042bf3`, `7ad3f3f0` / `2087636`): closes `V-219 N1-N4` and `V-207 N2` in `InvokerDisclosureChangeTargets.ts` & `InvokerDisclosureSettingsService.ts`, wires `scripts/invoker-disclosure-mutations.py` in `ci-drills.yml` and `scripts/ci-gate-steps.txt`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.242` → `1.0.0-beta.243`. Zero SQL migrations (`ledger` unchanged at `219`).

## [v1.0.0-beta.242] — 2026-12-08

### CLI `approve-batch` (`E1530`), Connections UX (`fa9f9b56`), HelpTip Docs Gate (`1f17e5b7`), RM-4 Leftovers, Admin Services UX (`7ffadbb8`), and Knowledge Reader/Snippet Fixes (`E1539`/`E1540`) (0 SQL migrations)

- CLI `approval approve-batch` (`ag/e1530-cli-approve-batch-20261208`, `a9351fab`, `E1530` / `ba60e4d8`): adds `relayhall approval approve-batch` in `cli/relayhall` and `cli/relayhall_session.py` with manifest-hash parity (`stepUpGrace.ts`), `GET /auth/step-up/methods` pre-prompt, `CLI_USER_AGENT`, inert error sinks, `docs/cli.md`, `cli/test_approval_batch.py`, and `backend/src/__tests__/stepUpGraceLive.test.ts`.
- Connections Automation Mark & Collapsed Advanced Sections (`ag/fa9f9b56-connections-ux-20261208`, `80571cda`, `fa9f9b56` / `RELAYHAL-33`, `RELAYHAL-43`): aligns `OwnConnectorsService.listForAccount()` automation-mark fields with `ServiceRegistry.mapRow`, converts `MyConnectionsPage` notices/errors into a fixed dismissible viewport toast (`.conn-toast`), and collapses the three Advanced `<details>` subsections by default.
- HelpTip Reference Docs & Anchor CI Gate (`ag/1f17e5b7-docs-helptip-a-20261208`, `92ffb2a5`, `1f17e5b7` PR A): adds `docs/approvals.md`, `docs/tasks.md`, and `docs/connectors.md`, adds missing anchors in `docs/knowledge-search.md` and `docs/services.md`, indexes them in `docs/README.md`, and enforces `scripts/check-doc-helptip-anchors.py` in CI.
- CodeMap RM-4 Core Relay Leftovers (`ag/rm4-leftovers-20261208`, `4488ae7e` + `7d2867f0`, `1902985a`): surfaces `triggerRebuild` failures via `logCaughtWarning` (`CodeMapRelayService.ts`), aligns mocked `makeCodeMapServiceRow` columns (`codeMapRm4Relay.test.ts`), and returns consistent HTTP `503` `error: 'Unavailable'` across `codeMap.ts` and `knowledgeRepositories.ts`.
- Admin Services UX (`ag/e1527-admin-services-ux-20261208`, `aaf0e666`, `7ffadbb8` / `E1527`): adds shared `PagedDisclosureList` (collapsed-by-default, search, role filter, 20/page pagination) across preflight and Gateway panels, plain-English enforcement switch `<HelpTip>` copy (switches remain OFF by default), `docs/services.md` enforcement subsections, and `ServicesDocLinks.test.ts`.
- Knowledge Search Snippet Cleanup (`ag/e1540-search-snippet-ui-20261208`, `6e3d96b5`, `E1540` / `c01add2b`): adds `stripLeadingFrontMatterForSnippet()` and `cleanKnowledgeSnippet()` (`knowledgeFrontMatter.ts`, `knowledgeSentinels.ts`, `KnowledgePage.tsx`, `knowledgeModel.ts`) so complete/truncated YAML front-matter, HTML comments, `rb:link/*` / `[[...]]` wrappers, and heading `#` noise are stripped from search snippets and match explanations.
- Knowledge `rb:link/*` Governed Note Link Reader Fix (`ag/e1539-rb-link-reader-20261208`, `6291bc69`, `E1539` / `13459b30`): handles `rb:link/<id>` markdown links in `knowledgeMarkdown.ts` strictly through `wikilinks?.hrefFor(...)` (preserving zero client-side handle synthesis), strips `id|` display prefixes, supports `#heading` fragments, marks unreadable links `.kn-wikilink-unavailable`, and preserves DOMPurify safety.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.241` → `1.0.0-beta.242`. Zero SQL migrations (`ledger` unchanged at `219`).

## [v1.0.0-beta.241] — 2026-12-08

### Active-Only Orb Cap (`2087646`), Sessions Spacing (`d841d490`), SSO Provider Recipes (`f3077c0d`), Full CI Timeout & Mutation Anchor Alignment (0 SQL migrations)

- Orb Active-Only `200+` Cap (`ag/orb-active-cap-2087646`, `9df7bd9c`, `2087646`/`6f981219`): adds `activeOnly?: boolean` to `TelemetryProjectionService.sessions` (`sessionsLegacy` + `sessionsRollup`) and updates `pluginAgentCounts` (`backend/src/routes/pluginHost.ts`) so `agents.active` and `agents.capped` are computed strictly from active non-short sessions (`>= 200`), never from idle/stale/finished totals.
- Sessions Page Reporting Sources Spacing (`ag/d841d490-sessions-spacing-20261208`, `7354eee3`, `d841d490` #2): places standalone `.telemetry-source-grouping-note` rule after `.telemetry-note` in `frontend/src/styles/telemetry-projection.css` so bottom margin (`var(--space-4)`) is preserved above `.telemetry-source-groups` while satisfying rendered-class ownership.
- SSO Provider Recipes & Entra Group Admission Alignment (`ag/f3077c0d-sso-docs-20261208`, `fe8064e4`, `f3077c0d`): adds `docs/sso-provider-recipes.md` covering Microsoft Entra ID and Google OIDC endpoint origins and logout behavior, updates `docs/sso-group-admission.md` `scopesRequested` guidance for Entra ID, and links from `docs/README.md`.
- Full CI Gate Timeout Alignment (`ag/ci-full-live-gates-a-timeout-90`, `570267f1`): raises `live_gates_a` `timeout-minutes` from `60` to `90` in `.gitea/workflows/ci-full.yml` and `.github/workflows/ci-full.yml` per `E1225`.
- Authority Edit Frontend Mutation Drill Anchors (`ag/authority-edit-fe-drills-anchors`, `a94ce1fe`): realigns 6 frontend mutation anchors and wires `--describe` in `scripts/authority-edit-frontend-mutations.py`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.240` → `1.0.0-beta.241`. Zero SQL migrations (`ledger` unchanged at `219`).

## [v1.0.0-beta.240] — 2026-12-08

### E1514 Live Test Alignment (`skillDraftProvenanceLive` & `toolsPageV16Live`)

- Skill Draft Provenance Live Audit Alignment (`ag/skill-provenance-audit-e1514-fix`, `778e9ecb`): updates `backend/src/__tests__/skillDraftProvenanceLive.test.ts` to assert `bundleSha256` (`^[a-f0-9]{64}$`) and `fileCount` (`skill_version_bundles`) on `skill.create`, `skill.create_version`, and `skill.publish` audit metadata after `E1514` (`1b64e1b1`).
- Tools Page v16 Live Parity Matrix (`ag/tools-page-v16-e1514-parity`, `ccd89241`): adds `E1514` `relayhall_skill_file_get` (`/skills/:id/versions/1/files/raw`) to `BUILTIN_TOOL_PARITY_MATRIX` in `backend/src/__tests__/toolsPageV16Live.test.ts`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.239` → `1.0.0-beta.240`. Zero SQL migrations (`ledger` unchanged at `219`).

## [v1.0.0-beta.239] — 2026-12-08

### Skill Attached Files Across SQL, REST, MCP, CLI & Dashboard (E1514, Migration 238) and Planner Cost Drill Alignment

- Skill Attached Files (`E1514`, `423a35d2`, `1b64e1b1`, Migration `238_skill_attached_files.sql` sha256 `517a98ec42777f6a15f61c4b34ff9001425d293eec3706a5669666e725903a4f`, `E454` approved in `E1523`): adds immutable `skill_blobs`, `skill_version_files`, and `skill_version_bundles` tables (`BEFORE UPDATE OR DELETE` triggers); staged blob upload (`POST /api/skills/:id/blobs` with rate limit, owner check, `2 MiB` parser cap, MIME/magic-byte validation, and staging quota), version file/manifest/download routes (`GET .../files`, `.../files/SHA256SUMS`, `.../files/raw` with `nosniff`, `attachment`, strict CSP, and `If-None-Match` `304`), MCP `relayhall_skill_get` manifest + `relayhall_skill_file_get`, CLI `skill files`, `skill download --verify`, and `skill update --attach*`, plus Dashboard `SkillFilesPanel` folder tree, script preview, diff notice, and draft uploader.
- Task Authorization Planner Cost Mutation Drill (`ag/planner-cost-jit-control2-fix`, `f7afae16`): adds `control-2` (`the point decisions filter candidates as text again`) to `OVER_JIT_ALSO` in `scripts/authorization-planner-cost-mutations.py` strictly gated on `reached_jit()` (`max(costs) >= jitAboveCost`).
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.238` → `1.0.0-beta.239`. SQL migration: `238_skill_attached_files.sql` (ledger `218` → `219`, `E454` approved under `E1523`).

## [v1.0.0-beta.238] — 2026-12-08

### Live CI & Mutation Drill Test Fixture Alignment for 5.4 Archive History (0 SQL migrations)

- Notifications/Timeline Live Actor Census (`ag/nt-live-batch-key-fix`, `ae22a4fe`): updates `(5) the runtime actor census` in `backend/src/__tests__/notificationsTimelineLive.test.ts` so `POST /tasks/bulk-archive` verifies the grouped `batch:<bulk_batch_id>:<event_name>` entry (`detail.batchId`, `actor.handle`, `batch.items` membership) introduced by `5.4`.
- Idempotency & Retry Contract Fixtures (`ag/idempotency-bulk-unarchive-test`, `65076be0`): registers `task.bulk.unarchive` (`POST /tasks/bulk-unarchive`) in `BASELINE_FIXTURES` and updates `RETURN_OPERATIONS` (`26 -> 27`) / `mounted` (`29 -> 30`) counts in `backend/src/__tests__/idempotencyContract.test.ts`.
- Mutation Drill Baseline Diagnostics (`ag/nt-baseline-log-diag-20261207`, `be7f88a0`): prints failing test titles, failure message summaries, and `baseline.log` tail on baseline failure in `scripts/notifications-timeline-mutations.py`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.237` → `1.0.0-beta.238`. `0` SQL migrations (ledger remains `218`).

## [v1.0.0-beta.237] — 2026-12-07

### Action Center My Requests Filter (2087645), Knowledge Graph Node Viewer (F14 Line 6), Sticky Sidebar & Search Focus Ring (E1520), Connector Self-Retire (cc4f503e), and Connections 3-Tab Setup Guide (E1519) (0 SQL migrations)

- Action Center `My requests` State filter clarity (`aa3f2a58` Subtask `2087645`, `34b818a8`): separates `All states` from explicit state filtering and simplifies approval row badges so submitted vs pending requests read cleanly.
- Knowledge Graph Filters Popover & Node Viewer Relations (`F14` Line 6, `1fd5de08` / `2085210`, `70c23bbc`): adds `KnowledgeGraphFiltersPopover`, `KnowledgeNodeViewerRelations` (`Shown`, lazy `Outgoing` with `via [[raw]]`, lazy `Backlinks` with `Locate on map` and `Quick peek`), directional edge styling, and inline `HelpTip`.
- Sticky Sidebar Header & Product-Wide Search Focus Ring (`E1520`, `#333`, `787509a7`): gives the sticky sidebar header an opaque flush background and unifies `:focus-within` / `var(--focus-ring)` styling across search surfaces.
- Connector Self-Retire (`cc4f503e`, `5c9fdabe`): adds `POST /api/principals/me/connectors/:id/retire` for login-session registry connector owners and removes the root-only guard on `MyConnectionsPage` (`Retire connector`).
- Connections `Setup` 3-Tab Guide & Advanced Credential Picker (`E1519`, `#332`, `2c4d4648`): replaces the legacy Connections Setup panel with `ConnectionSetupPane` (sharing the 3-tab `.conn-step3-tabs` wizard) and moves `Credential to edit` into `Advanced -> Credentials & Technical Setup -> Scopes on this credential`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.236` → `1.0.0-beta.237`. `0` SQL migrations (ledger remains `218`).

## [v1.0.0-beta.236] — 2026-12-07

### Connector Device Names & Multi-Host Warning (4.4) and Bulk Archive History & Grouped Batch Events (5.4) (Migrations 236, 237)

- Connector Device Names & Multi-Host Warning (`4.4`, `6b4ac18b`, Migration `236_connector_device_names.sql` sha256 `b41fda0eca714fce9773a1ae7a173e93b3f747b3093c3defcc8452640ff73d65`): adds `device_name` and `share_os_hostname` columns on `principals`, `PATCH /api/principals/me/connectors/:id/device` + `relayhall connectors device` CLI command + `--device-name` option, multi-hostname mismatch detection and privacy-preserving hostname suppression (`share_os_hostname=false`) across My Connections, Connect Agent Wizard, and Agent Sessions Reporting Sources.
- Bulk Archive History & Grouped Batch Events (`5.4`, `c8e14ecb`, Migration `237_bulk_archive_batch_id.sql` sha256 `d0b5fa1a5cb39630e9755bc6001a06aca080bd4f830d38a55d7a7d1751a1bf28`): adds `archive_batch_id` column + partial index on `tasks`, records structured `task.archived_batch` timeline history events across bulk archives, adds `ArchiveHistoryModal` (`Archive history` button on TasksPage + per-batch `View in Timeline` deep-link + `?batch=` filtering in `TimelinePanel`), and satisfies `861605b5` / `RELAYHAL-39`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.235` → `1.0.0-beta.236`. SQL migrations: `236_connector_device_names.sql`, `237_bulk_archive_batch_id.sql` (ledger `216` → `218`, E454 approved under `E1517`).

## [v1.0.0-beta.235] — 2026-12-07

### Task Agent Sessions & Spend KPI/metadata tiles redesign (E1504) and ci-drills timeout + compiled Access Explorer hardening (zero migration)

- Task Agent Sessions & Spend Summary Tiles Redesign (`E1504`, `c2997f25`, zero SQL migrations): separates the 7 scalar numeric KPIs (`Active`, `Stale`, `Total sessions`, `Wall-clock time`, `Summed session duration`, `All tokens`, `Estimated cost`) inside container-responsive `.telemetry-task-kpi-grid` (`4+3` / `3+2+2` / `2`-col + full-width `Estimated cost`) from categorical metadata (`Models` via compact `12px` `<ModelChip>` pills and `Efforts` via `.telemetry-task-effort-chip` pills inside `.telemetry-task-meta`), adds `<HelpTip>` to the header, and excludes `.help-tip-trigger` from generic section button styling in `TaskDetailPage.css`.
- CI Drills Timeout & Compiled Access Explorer Hardening (`edfff71e`, zero SQL migrations): bumps `change_request_drills.timeout-minutes` from `120` to `240` in both `.github/workflows/ci-drills.yml` and `.gitea/workflows/ci-drills.yml` (byte-identical) per E1225, adds `ANALYZE` before `dist/server.js` startup in `backend/scripts/access-explorer-compiled-drill.js`, and guards `stated()` against non-200 / missing `explorer` payloads so timeout/503 diagnostics report their HTTP status instead of `TypeError`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.234` → `1.0.0-beta.235`. Zero SQL migrations (`235` latest).

## [v1.0.0-beta.234] — 2026-12-07

### Connector Pages Tier 1/Tier 2 restructure (5.2), Unified Approvals Review redesign (5.5), and Unified Page-Header progressive folding (5.1; zero migration)

- Connector Pages Restructure (`5.2`, `90d39f25`, `E1501`/`E1502`, zero SQL migrations): trims `MyConnectionsPage` Tier 1 to everyday actions (`Pair a computer`, `Hold`, `Setup`, `Advanced`) and organizes Tier 2 (`Advanced`) into 3 collapsible subsections (`Access & Authority`, `Credentials & Technical Setup` retaining `InvokerDisclosurePanel` and the `RELAYHAL-41` secret modal, and `Sub-Agents, Budgets & Lifecycle`) with `<HelpTip>`/`<HelpLabel>` annotations; organizes `ServicesPage` into Tier 1 (`KnowledgeSourceRegistrationPanel`) and collapsible Tier 2 disclosures (`Platform enforcement switches`, `Gateway borders, venues & platform links`) with `<HelpTip>`.
- Approvals Review Redesign (`5.5`, `901a1fd6`, `E1497`/`E1498`, unblocks `RELAYHAL-36`, zero SQL migrations): replaces inline and batch approval review surfaces with `UnifiedApprovalReviewCard` (`Who -> What changes -> Why -> Related -> Timing -> Decision controls -> History`, `Now | Requested | You approve` comparison table with collapsed unchanged rows, `+ Added`/`- Removed`/`~ Changed` badges, `Copy as JSON`, `BeforeAndAfter` landmark, and `Lifecycle renewal status`), adds Hub `"Select all I can decide"` + sticky batch action bar + non-selectable explanations, and partitions `approval.decide_batch` vs sequential `approval.decide` while keeping server step-up rules intact.
- Unified Page-Header Folding (`5.1`, `e6407a17`, `E1488`, zero SQL migrations): adds shared `<PageHeader>` (`ResizeObserver` `More` menu folding, `Filters` drawer with removable chips and `Escape` focus restore, and `< 1280px` top-chrome clearance) across `ProjectsPage`, `SkillsPage`, `KnowledgePage`, `ReportsPage`, `BlueprintsPage`, `ToolsPage`, `PersonalitiesPage`, and `NotificationsPage`, resolving `1024px` bell overlap and mobile header clearance.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.233` → `1.0.0-beta.234`. Zero SQL migrations (`235` latest).

## [v1.0.0-beta.233] — 2026-12-07

### Agent Sessions active count & 1-tile-per-Connector (`4.3`), `<HelpTip>` pattern (`5.3`), Wave 3 UI fixes (`4.1`/`4.2`/`4.5`/`4.6`/`4.9`/`4.10`/`RELAYHAL-41`), Project Map glow & WS finish broadcast (`RELAYHAL-14`), Verifier subtask skip parity (`4.6`), Stats Work 7d/30d monotonicity (`4.8`), `nginx /.well-known/` discovery proxy (`E1471 #19`), and CI fixes & `scale_load` Turbo (`E1471 #14`/`#15`; zero migration)

- Agent Sessions active count & 1-tile-per-Connector (`4.3`, `b1f9a1ce`, `E1492`/`E1493`, zero SQL migrations): adds `TelemetryProjectionService.activeSessionCounts` (`TELEMETRY_STALE_MS` 9m, excludes only terminal `event_kind='session'` closures, removes 200-row cap), exposes `routes/telemetry.ts` active counts, and collapses Sessions presence to 1 tile per Connector (`collapsePresenceByConnector`) with channel chips, interactive `Channels` filter chips, and explicit grouping copy.
- Product-wide `?` Help Pattern (`5.3`, `e34db16e`, `E1502`, zero SQL migrations): adds shared `<HelpTip>` and `<HelpLabel>` portal `role="dialog"` popover with viewport edge clamping, `Escape` focus return, and `PRODUCT_URL` docs links.
- Wave 3 UI & `RELAYHAL-41` (`7b7ad698`, `4.1`/`4.2`/`4.5`/`4.6`/`4.9`/`4.10`/`RELAYHAL-41`, zero SQL migrations): pins `< 1280px` `.task-detail-back` beside `.sidebar-hamburger`, switches `.task-detail-rail-mosaic` to column-packed CSS masonry, fixes sticky nested Sessions timeline headers (`z-index: 4`), isolates `.scroll-table-viewport` stacking (`isolation: isolate`), adds Task status `toast?.showSuccess`/`showError`, `['task-timeline', taskId]` invalidation and inline `.task-detail-subtask-blocker` (`Complete`/`Skip` + `Complete Task`), exposes real `<a href>` links across board/timeline/activity rows (`TaskCard` `controlKitConsumption` ratchet `3 -> 2`), and moves Connect/Rotate one-time secret reveals into a centered `createPortal(..., document.body)` modal (`z-index: var(--z-modal)`) with `Copy secret` and `"I have saved it"`.
- Project Map glow & WS finish broadcast (`7.1 RELAYHAL-14`, `b3955de3`, zero SQL migrations): stops `data-agent-active="true"` when Tasks are `review`, `completed`, or `archived` (`statusAllowsActiveGlow` in `TaskCard.tsx` and `MapView.tsx`) and emits post-`COMMIT` `taskManagerDB.emit('task.updated', ...)` in `TaskElementService.finish()`.
- Subtask parity & Verifier skip authority (`4.6`, `b3638f0d`, `E1500`, zero SQL migrations): maps `subtasks/.../skip` to `action = 'verify'` in `sharedAuthorization.ts` and `VERIFY_POST_PATH` in `taskRoleActShapes.ts` so assigned Verifiers can skip subtasks without `tasks:write` while preserving open-subtask completion refusal parity.
- Stats Work range monotonicity & partial-history notice (`4.8`, `18eb34d1`, `E1500`, zero SQL migrations): preserves `'live'` classification for the active 7-day window in `classifyWorkDays` across `30d`/`90d`/`365d`/`all`, clamps `range=all` in `WorkStatsService`, and displays `formatWorkPartialHistoryNotice` beside Work tiles.
- Well-known discovery proxy (`E1471 #19`, `57c57610`, zero SQL migrations): adds `location ^~ /.well-known/` (`gzip off`, backend proxy + forwarded origin headers) to `frontend/nginx.conf`.
- Fast-CI & `ci-drills` fixes and `scale_load` Turbo routing (`E1471 #14`/`#15`, `5ccddf5e`, `ed4363c0`, zero SQL migrations): fixes `rejectInvalidTaskIdParam` on `POST /tasks/:id/invoker-assertion`, aligns `toolsPageV16Live.test.ts` with `relayhall_stats_work_get`/`compare_get`, adds the CI Postgres guard in `scripts/content-consent-acts-mutations.py`, and routes `scale_load` in both `ci-full.yml` files onto `relayhall-turbo`.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.232` → `1.0.0-beta.233`. Zero SQL migrations (`234` latest).

## [v1.0.0-beta.232] — 2026-12-07

### Invoker identity Pull S2 and owner disclosure notice (94da35d1, 7ad3f3f0, D-61), Stats and Analytics v2 S4, S5a, S5 and S6 (529a9c61), Connector selectability list/point parity (a45ca1dc), Decision-wake isolation and Fast-CI drill-anchor gate (9b761f09, D-67), and four orphan mutation drills wired into ci-drills (2087638; zero migration)

- Invoker identity Pull S2 and owner disclosure notice (`94da35d1`, `7ad3f3f0`, `1dbc3225`, `1cb3e4d9`, `E1469`, `D-61`, zero SQL migrations): adds fail-closed short-lived `rh-invoker-assertion+jwt` pull assertions (`POST /api/tasks/:id/invoker-assertion` under `FOR UPDATE OF t` with `A-9` snapshot staleness `409 INVOKER_STALE`/`INVOKER_NONE`/`INVOKER_DISABLED`, `POST /api/assertions/invoker/introspect`, `GET /.well-known/relayhall-assertion-jwks`, and `deriveInvokerPairwiseSubject` failing closed `503 GATEWAY_ISOLATION_SECRET_UNCONFIGURED`), MCP `relayhall_task_invoker_assertion_get` + `relayhall_service_invoker_disclosure_get`, CLI `relayhall task invoker`, the `"What this Connector is told"` disclosure UI with step-up widen/narrow, and owner-only `service.invoker_disclosure_changed` Timeline notices (`InvokerDisclosureChangeTargets.ts`, `TimelineService.ts`, `TimelinePanel.tsx`).
- Stats and Analytics v2 Slices S4, S5a, S5, and S6 (`529a9c61`, `cff8ab11`, `25f26460`, `ee5a7b3a`, `E1415`, zero SQL migrations; `S7` group-owner tier stays fenced off): adds `GET /stats/work` (`W1`–`W12` live + `work_metric_daily` + `work_metric_day_gaps` `null` buckets, `503 WORK_ROLLUPS_NOT_READY` on `>=30d` before first freeze, `by=metric|account|group|connector|project`, `D8 unattributedCount`, `C3` post-cache `applyProjectReadMask`) and estate-only `GET /stats/compare` (`2`–`6` `account:<id>`/`group:<id>` subjects), MCP `relayhall_stats_work_get` + `relayhall_stats_compare_get`, CLI `relayhall stats work`/`compare`, `/dashboard/stats` Overview/Work/Compare tabs (`StatsSubjectBar`, `StatsWorkTab`, `StatsCompareTab`, S6 Knowledge estate totals card hidden on `own`), and S5a chart/crosshair accessibility and spline geometry fixes.
- Connector selectability list/point parity (`a45ca1dc`, `9151bc92`, zero SQL migrations): aligns `taskReadListWithCtes` plain `shepherd=P`/`verifier=P`, Agent arms, and `role_link` (`GrantService.roleLinkedTaskFromAndWhereSql`, `verificationGuardSql.roleLinkSelectionAllowedSql`, `sel_p` alias) with `sqlCondition` point checks under `connector_selectability_enforced`, backed by PG16 `taskReadListCteParityLive.test.ts` and `task-list-read-index-mutations.py --live` (`10/10` killed).
- Decision-wake shared-DB isolation and Fast-CI `--describe` drill-anchor gate (`9b761f09`, `2087642`, `D-67`, `d9f57dfd`): strips `hold` and `lifecycle-stale` prior to `ACTIONS_KIND_CAP` (`200`) slicing in `NotificationActionsService` (`forOwnerBearer: true`), adds `decidableOnly` fast path to `ApprovalHubService`, batches `ConnectorWakeService.runPass()` withdrawal checks with `setImmediate` re-scan, replaces raw pre-counts in `decisionWakeLive.test.ts` with `openOwnerDecisionIds`, repairs 4 drifted `--describe` scripts, and wires `scripts/check-drill-anchors.py` + `scripts/test-drill-anchors-gate.py` into Fast CI.
- Four orphan mutation drills wired into `ci-drills.yml` (`2087638`, `c70d1c45`): connects `connector-selectability-clearing-mutations.py`, `content-consent-acts-mutations.py`, `review-lifecycle-defects-mutations.py`, and `role-profile-cross-role-mutations.py` (`control 6` fixed) into `.github`/`.gitea/workflows/ci-drills.yml` (`285` censused gate steps).
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.231` → `1.0.0-beta.232`. Zero SQL migrations; MCP tool count `170` → `174`.

## [v1.0.0-beta.231] — 2026-12-06

### Independent Verifier subtask verdicts & skip (D-73 / E1465), Task Header v2 & Success Criteria width, independent Role Blocks grid, Archive toast reopen, Sessions Reporting Sources tiles & OTLP benign skips, and Connect Wizard Step 3 + D-63 CLI pairing sync (cf61fc47, 08e36f18, 4af96352, ad038133, 861605b5, 3e6f46b8, 06c00d15, 008d6ef1; zero migration)

- Independent Verifier subtask verdicts and `/skip` (`cf61fc47`, merged at `c6ba4ebd`, D-73 + E1465): allows an assigned independent Verifier (`tasks:verify`, never claimant or `subtask.review_requested` self-mover per E1417) to approve or reject slice subtasks while the parent Task is `in-progress` (keeping `escalate` `review`-only) and adds `/skip` with optional `note`/`reason` (also wired in `cli/relayhall skip-subtask --note` and OpenAPI); registers the new C1 claimant guard line in `groupOwnerReaderRegister.test.ts`.
- Task Header v2 fold & Success Criteria (`08e36f18`, `4af96352`, merged at `0c1b8b73`, E1462/E1463): aligns `HEADER_FOLD_STEPS` and `TaskHeaderNotices` to exact progressive right-to-left single-row folding while preserving `roleEditAccess`, `CREATED_PARKED_TEXT`, and `projectId`, and stretches `.task-detail-verifier-block` (`Success criteria`) to full rail width.
- Independent Role Blocks grid (`ad038133`, merged at `0c1b8b73`, E1456): separates `Assignee`, `Shepherd`, and `Verifier` into independent top-level `left-rail` tiles in a `16px` CSS Grid (`gap: var(--space-4)`).
- Bulk Archive toast & reopen (`861605b5`, merged at `0c1b8b73`): holds bulk-archive outcome toasts with `TOAST_UNTIL_CLOSED`, adds the `Archive details` reopen button (`hasArchiveAttention`), and uses opaque `var(--bg-elevated)` toast surface in `relay-light`.
- Agent Sessions & Reporting Sources (`3e6f46b8`, `06c00d15`, merged at `6117f1c0`, E1452/E1453): places filter bar and `KEY` legend above compact `Reporting sources` tiles, resolves `device` in `TelemetryProjectionService` and `activeSessionCount` on `/api/telemetry`, adds MIT-safe geometric connector icons and external owner `/access-map` badge, and suppresses benign OTLP Tier-0 skips (`TELEMETRY_BENIGN_SKIP_CODES`) from falsely marking `otlp-http` degraded.
- Connect-your-agent Wizard Step 3 & CLI pairing sync (`008d6ef1`, merged at `6117f1c0`, E1459/E1467/E1469/D-63): 3-tab Step 3 (`Download installer`, `Agent Bootstrap` short-lived exchange prompt keeping `rh_` tokens out of chat, `Technical details` with close guard), and `PairComputerPanel` per-reservation binding (`GET /connectors/:id/pairing`, aligned with `cli/relayhall_pairing.py`).
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.230` → `1.0.0-beta.231`. Zero SQL migrations; MCP tool count stays `165`.

## [v1.0.0-beta.230] — 2026-12-06

### Bulk remap of drifted Connector options (OL-4; migration 235)

- Bulk remap of affected assignments, OL-4 (21169f08; migration 235 `235_connector_drift_remap_retry.sql` sha256 `37af52931794654c5d8eb7eb5b7eab442030dd8f7cc30c81cf7f4eaa30aec82b`): `POST /services/:id/drift/remap` previews (`?dryRun=true`, route ceiling `services:read`) and applies (`SESSION_ONLY` login-session act with `Idempotency-Key` operation `connector.drift.remap`, replay `return`, and `expectedPreviewHash`) a bulk remap for one Connector and one drifted address (`replace`, `clear`, `useDefault`, or `repin` for `pin:N`). Each item is written through the single-item writer for its holder kind (Task roles, Project/Phase defaults as a full replace, Blueprint drafts via `BlueprintRegistryService.store`) inside one transaction with per-item savepoints; a stale `expectedPreviewHash` refuses `409 REMAP_PREVIEW_STALE` with nothing written; one `connector.drift.remap` audit row is recorded per apply; timeline entries carry the batch; a login-session bulk remap sends no owner notice, matching a single edit (D-70); free unit-input values never enter previews, hash inputs, or audit rows (C3).
- D-69 / D-69a (`expectedPreviewHash` and `connector.drift.remap` idempotency): bulk remap apply requires `expectedPreviewHash` matching the server-recomputed preview and adds `connector.drift.remap` (`cred`/`user` scope, `return` policy) to `operation_idempotency_records` CHECK constraints via migration 235 (redefined verbatim from migration 203 plus `connector.drift.remap`).
- MCP `relayhall_connector_drift_remap_preview` (read-only preview; MCP tool count `164` → `165`), CLI `relayhall drift remap`, and the dashboard Affected assignments panel bulk-remap form (`AffectedAssignmentsPanel.tsx`).
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.229` → `1.0.0-beta.230`.

## [v1.0.0-beta.229] — 2026-12-06

### Affected assignments queue for drifted Connector options, runner and invoker identity, My requests with one sign-in for credential and Warrant requests, the Connect-your-agent wizard and computer pairing, Warrant and Blueprint usage limits, the Orb core, and drill repairs (OL-3, Runner identity S1 and A-7, My requests S1–S5, Connect-your-agent wizard A–D, F7-QUOTA S3, Orb core K1 and K2, drill repairs 9b761f09; migrations 230, 233 and 234)

- Affected assignments queue, OL-3 (e048d8f9; d2fd576d, e048d8f9; migration 230 `230_action_seen_adjust_kind.sql`): `GET /drift` and `GET /services/:id/drift` list the open Task roles, Project and Phase defaults and Blueprint drafts that hold a withdrawn or changed Connector option, grouped by Connector and option. Only holders you may read are listed or counted; a Connector you cannot read shows its class only. The Action Center gains a fifth kind, `adjust`, one item per readable Connector with drifted holders (migration 230 widens the seen-mark key to `adjust:<id>`). My connections has an "Affected assignments" panel per Connector. MCP `relayhall_connector_drift_list` (MCP tool count `163` → `164`) and the `adjust` kind in `relayhall_action_items_list`; CLI `relayhall drift` and `relayhall actions --kind adjust`. As built (D-62), the MCP drift tool asks for what the REST route asks for (`tasks:read`, then each Connector filtered by what you may read); it is not also held to `services:read`.
- Runner and invoker identity, Runner S1 (99e97dcb; migration 234 `234_invoker_provenance_and_disclosure.sql`): arming, arming again, re-arming, creating armed and a Blueprint step created armed record who invoked it, server-written, in the same transaction as the audit row; an armed snapshot is kept on the Task. Requests naming those columns are refused `SERVER_WRITTEN_FIELD`. Migration 234 adds the invoker and snapshot columns on Tasks, the per-Connector disclosure columns on services, and the change target `connector.invoker_disclosure` (89 targets). Arming an already armed Task now writes its own `task.arm` audit row.
- Runner S1 follow-up, A-7 (d35dc4db): `GET /services/:id/invoker-disclosure` (the Connector, its owning Account and an administrator session; ids only, anyone else gets a concealed 404) and `PUT /services/:id/invoker-disclosure` (login session only; a bearer is refused and pointed at the `connector.invoker_disclosure` request). Widening is an administrator's act with a step-up; the owner's narrowing is immediate; turning push back on is refused for every caller. Arming an armed Task again now re-runs the Connector selection and role drift checks first, so it can be refused (V-219 R6). CLI `relayhall service invoker-disclosure` and `set-invoker-disclosure`. No MCP tool and no dashboard yet.
- My requests S1–S4 (401a07be; 43f69f3f, 791e3464, 3f078c16, 401a07be; no migration): `GET /approvals?view=mine` lists every request filed by your own chain (your Account, its Connectors and their Agents); no administrator or root arm widens it. A My requests page with state, kind and filed-by filters, a shared request row and state chip, withdraw only where allowed. MCP `relayhall_access_request` status takes `scope own|subtree` (a Connector sees its own and its Agents' requests, never a sibling's or its Account's); CLI `approvals mine`, `approval mine` and `access-request status --scope subtree`. No tool added.
- My requests S5, one sign-in for credential and Warrant requests (589d5198; migration 233 `233_step_up_token_manifest_hash.sql`): owner ruling E1425 moves request kind `credential` and change target `warrant.create` into the batch class (classes now L 2 + B 25 + H 62 = 89); issuing a credential and resuming a Warrant still need one sign-in each. Migration 233 adds `step_up_tokens.manifest_hash`, so every approval in a batch names its batch in its audit row and event. The review page shows each request's lapse time, collect clock, every requested scope and every Warrant field. The batch switch `RELAYHALL_APPROVAL_BATCH` is off by default; where a deployment has it on, credential and new-Warrant requests join the reviewed batch as soon as this release is installed.
- Connect-your-agent wizard and computer pairing (wizard line tip 119805ae; slices A 3c26e893, C 18d0684f and 52a8180d, B 92927820, D df9e362f, A-R3 119805ae; no migration): the last wizard step is numbered blocks saying where each one runs; My connections gains "Pair a computer" for owned harness connections; CLI `relayhall connectors pair` and `connectors pairing list|approve|deny`. The pairing prompt now checks `connector status` before installing (step 2) and says the person approves the device, never the agent (step 4). The four CLI pairing verbs need a `login --account` session and refuse a Connector credential. The agent-first path is offered on Windows only; elsewhere the manual path is shown. A code made in the CLI is approved in your terminal (`relayhall pairing approve`); the page does not list it yet (V-209 R3, D-63). The pairing pane shows a device and words only for its own code. Docs: an agent-first setup section and a where-to-run table.
- Warrant and Blueprint usage limits, F7-QUOTA S3 (a3f12d30; a8eaa9e3, a3f12d30; no migration, `warrants.agent_quota` shipped with 232): `POST /warrants` takes `agentQuota`; a value above the deployment default needs root or an administrator session. The Warrant edit judges each key's direction; `run_daily` (Agents minted by a Connector in the last 24 hours) is counted at the Warrant mint door under a `FOR NO KEY UPDATE` lock on the Connector, only when a limit is set. Blueprint setup takes `maxConcurrent`, `maxTotal` and `agentQuota`; `rh.blueprint/1.3` adds per-role `quota`; setup preview suggests limits but never applies them unless sent. The warrant form and setup edit the limits; CLI `warrants` prints them.
- Orb core K1 and K2 (641e72a6; no migration): one identity widget in the sidebar, never two. A new host message `relayhall-plugin-open` v1 opens Sessions or Stats from a widget only on a user activation and only to targets in a fixed host map; no URL is taken from the frame. This is a contract change for every `rh.plugin/1` widget: the frame is same-origin, so its sandbox is no wall. Bridge members `holds` (a count of your Account's own held Connectors, no ids) and `agents` (per-state counts of your own sessions).
- Connector and Agent keys are refused (403) when they create a Task that is already completed, or one with completed subtasks; this has been so since beta.227 (owner ruling E1417, D-66). Signed in as the Account Owner you are not refused. Two full-tier tests are repaired to check the refusal and then reach the disposition audit through archive (282403a9, carried by bacd7e7f).
- Drill repairs, test and CI only (card 9b761f09; no product change): inheritance, Timeline payload, self-approval lift and paging controls (bacd7e7f; d2543f98, 282403a9, 9f0a74d4, bacd7e7f); knowledge console and Sources tab drills (7d433ce2; 630c4361, 7d433ce2); Blueprint descriptor/setup and authority-preview Verifier anchors (f005036e); authority-edit N14, Blueprint runtime d4/d1 and gate D7 anchors (ab9bc3ac); a role change records field names, never a Shepherd or Verifier value (6fcb0e17); two orphan drills re-anchored (3d196420).
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.228` → `1.0.0-beta.229`.

## [v1.0.0-beta.228] — 2026-12-05

### Clean-install path, SSO/SCIM directory and certificate gaps, usage quotas on MCP and the CLI, Connector option drift run block, Agent-arm selectability re-check and drill repairs, and work-metric daily rollups, a readable Sessions table with "My agents" by default, inline "Needs adjustment" notices, per-principal usage limit overrides, and Action Center polish (clean-install G1–G9, SSO G2–G5, F7-QUOTA S1 and S2, OL-2, drill repair 33309, Stats v2 S3, Sessions table and "My agents", OL-2b and OL-2c, E1434/E1436 polish; migrations 231 and 232)

- Clean-install path (`cli/relayhall`, `setup.sh`, `README.md`, `docs/getting-started.md`, `docs/principals.md`, `docs/cli.md`, `INSTALL-FOR-AGENTS.md`): `relayhall connectors create` registers a Connector and issues its first credential the way the dashboard wizard does; `credential issue` on an Account is refused unsent and names the verb that works; plain `login` says it is the break-glass sign-in. `identity-provider create|update` read the client secret only from `--client-secret-file` (`-` = standard input) or `--client-secret-prompt`; a value given with `--client-secret` is refused and nothing is sent. `setup.sh --with-default-knowledge` refuses rootless Docker, Docker Desktop and hosts not run by systemd. The docs show the first-administrator + Connector credential path and what single sign-on needs before an identity provider is connected.
- SSO/SCIM gaps G2–G5 (`backend/src/routes/scim.ts` and the SSO client assertion, `cli/relayhall`): `GET /scim/v2/Groups` answers `displayName eq` and `externalId eq` and refuses any other filter with `400 invalidFilter`, and honours `excludedAttributes=members`; User PATCH ignores unmapped non-authority paths and maps the work e-mail (authority paths stay refused); `POST /Users` with `active=false` creates the Account disabled; the `private_key_jwt` assertion header carries `x5t` and `x5t#S256` of the certificate stored with the key, and `identity-provider create|update` gain `--client-certificate-file` (together with the secret-file/prompt options above). Interoperability with a real Microsoft Entra ID tenant has not been drilled yet; the recipe keeps its certificate warning.
- Usage quotas, F7-QUOTA S1 (`backend/src/mcp/registry.ts`, `backend/src/mcp/toolHumanMetadata.ts`, `cli/relayhall`, `docs/mcp.md`, `docs/cli.md`): MCP `relayhall_usage_quota_report` (one `POST /telemetry/quotas`) and `relayhall_usage_quota_list` (one `GET /telemetry/quotas`); CLI `relayhall quotas report --file F|-` and `quotas list`. No limit is set over MCP. The dashboard has no usage-quota panel yet. MCP tool count `160` → `162`.
- Connector option drift on more surfaces, OL-2c (`backend/src/services/ExecutionDriftService.ts`, `backend/src/routes/tasks.ts`, `backend/src/routes/defaultRoleDefaultsRoute.ts`, `backend/src/services/BlueprintRegistryService.ts`, `backend/src/mcp/registry.ts`, `cli/relayhall`, `frontend/src/components/tasks/`, `frontend/src/components/projects/DefaultRolesSection.tsx`, `frontend/src/pages/BlueprintBuilderPage.tsx`, `docs/services.md`): `GET /tasks` and `GET /tasks/board` items carry `executionNeedsAdjustment` (true or false, no detail), shown as a board badge, a line in MCP `relayhall_task_list` and in CLI `list`; the Project and Phase default-role-profiles reads answer `needsAdjustment` per role (detail only for a reader of the Connector), with notes under the affected fields; Blueprint drafts are judged on get and save, with marks under the role field in the builder. On the Task page the note sits under the affected field and one "Adjust <role> execution" button replaces Edit while a role blocks. No migration; MCP tool descriptions unchanged.
- Usage limit overrides, F7-QUOTA S2 (`backend/src/migrations/232_principal_quota_overrides.sql`, `backend/src/services/QuotaResolver.ts`, `backend/src/services/QuotaOverrideService.ts`, `backend/src/services/ApprovalService.ts`, `backend/src/services/ChangeRequestService.ts`, `backend/src/routes/principals.ts`, `backend/src/mcp/registry.ts`, `cli/relayhall`, `frontend/src/pages/IdentityDetailPage.tsx`, `docs/mcp.md`, `docs/cli.md`): migration 232 adds `principal_quota_overrides`, `warrants.agent_quota` and the `principal.quota` change target (88 targets). The mint, access-request and change-request doors read one effective limit: the principal's own live override, then a Warrant value for an Agent (no route writes it yet), then the deployment default. `GET /principals/me/quotas` and `GET|PUT|DELETE /principals/:id/quotas`; writes are human-session only, a raise above the default needs an administrator session and a step-up, and an unreadable principal answers as unknown. MCP `relayhall_quota_get` (read only; MCP tool count `162` → `163`); CLI `relayhall limits get|set|clear`; a Limits section on Connector and Agent detail pages. Limits that are not counted yet are refused with `QUOTA_NOT_ENFORCED`.
- Connector option drift, OL-2 (`backend/src/utils/optionDrift.ts`, `backend/src/services/ExecutionDriftService.ts`, `backend/src/routes/tasks.ts`, `backend/src/services/TaskManagerDB.ts`, `docs/services.md`): a Task whose Connector option was withdrawn or changed reads as needing adjustment, and automatic runs (create, arm, re-arm, claim, Agent mint, wakes, native-execution starts) are held with `409 ROLE_NEEDS_ADJUSTMENT` until it is adjusted; a born-armed Task is created parked; the owner gets one notice per change.
- Agent-arm selectability re-check and drill repairs, drill repair 33309 (`backend/src/utils/verificationGuardSql.ts`, `backend/src/services/AuthorizationService.ts`, `backend/scripts/dashboard-authorization-mutation-drill.ts`, `scripts/shepherd-run-mutations.py`, `scripts/verification-modes-mutations.py`): the Connector selectability re-check in the `verifier-agent` and `shepherd-agent` arms is decided once per statement on the acting Agent's bound Task instead of once per Task row (f7c6ed0c), which restores the Task-list planner cost; no authorization decision changes. A new test drives both Agent arms with enforcement on, point and list. The dashboard-authorization and shepherd-run drills are re-anchored on the moved code, and the verification-modes drill names its extra test and aims its verifier-agent negatives at the arm again.
- Work-metric daily rollups, Stats v2 S3 (`backend/src/migrations/231_work_metric_rollups.sql`, `backend/src/services/WorkMetricRollupService.ts`, `backend/src/scripts/workMetricBackfill.ts`, `backend/src/server.ts`, `docs/telemetry-rollups.md`): migration 231 adds `work_metric_daily`, `work_metric_days`, `work_metric_day_gaps`, the control row `work_metric_state` and two indexes on `task_stream_entries` and `tasks`. The hourly retention tick freezes each closed UTC day once (a frozen day is never corrected); days before the first frozen day are filled by an operator with `node dist/scripts/workMetricBackfill.js --status | --run --from YYYY-MM-DD`, which never touches a frozen day and records MCP days past the action log's retention as "not recorded".
- Test only, `taskProjectTargetAuthorization` completion barriers (`backend/src/__tests__/taskProjectTargetAuthorization.test.ts`): the whole-Task completion cases wait on the child writer's real parent lock instead of a fixed barrier; no product change.
- Readable Sessions table, frontend only (`frontend/src/pages/SessionsPage.tsx`, `frontend/src/components/ui/ScrollTable.tsx`, `ModelChip.tsx`, `OverflowList.tsx`, `frontend/src/components/telemetry/sessionGlyphs.tsx`, `TaskAgentSessionsPanel.tsx`, `frontend/src/styles/telemetry-projection.css`, `scripts/mobile-overflow-census.mjs`): the Sessions table keeps its header and first columns pinned while it scrolls, shows models as chips and unfolds long lists in place; the Task's agent-sessions panel uses the same pieces. No backend or API change.
- Sessions "My agents" (`backend/src/services/TelemetryReadScope.ts`, `backend/src/services/TelemetryProjectionService.ts`, `backend/src/routes/telemetry.ts`, `backend/src/mcp/registry.ts`, `cli/relayhall`, `frontend/src/pages/SessionsPage.tsx`, `docs/observability.md`, `docs/mcp.md`, `docs/cli.md`): the Sessions and presence reads take `whose=mine|all`; `mine`, the default, lists the sessions of your own agents, and `all` lists everything you may see, which only root widens beyond your own Account. The Sessions page opens on "My agents" with a switch; MCP `relayhall_telemetry_presence_list` and `relayhall_telemetry_sessions_list` and the CLI take the same choice. No tool added (MCP tool count stays `163`), no migration.
- Inline "Needs adjustment" notices, OL-2b, frontend only (`frontend/src/components/tasks/RoleNeedsAdjustmentNotice.tsx`, `TaskRoleProfilesSection.tsx`, `frontend/src/pages/TaskDetailPage.tsx`, `frontend/src/pages/TaskCreatePage.tsx`, `frontend/src/types/task.ts`): each role on the Task page whose Connector option was withdrawn or changed shows a notice inside its role card, with detail only when the reader may see the Connector and never the held value; a Task created parked because of it says so after create. 
- Action Center polish, E1434/E1436, frontend only (`frontend/src/pages/TasksPage.tsx`, `frontend/src/components/Toast.tsx`, `frontend/src/hooks/useToast.ts`, `frontend/src/components/notifications/TimelinePanel.tsx`, `frontend/src/utils/bulkArchiveFailure.ts`): a bulk archive reports its outcome as a toast instead of a panel of raw ids, and a warning toast stays until it is closed; the Timeline Scope control no longer clips and its filters are toggle chips.
- Version truth (`backend/package.json`, `frontend/package.json`, lockfile roots, `deployment/sbom/*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): `1.0.0-beta.227` → `1.0.0-beta.228`.

## [v1.0.0-beta.227] — 2026-12-05

### Server-decided Shepherd/Verifier pickers, Connector option history, execution-options v3.8 repair, Verifier-only completion for Connectors and Agents, Stats audience and filters, and knowledge Project coverage allow-list (RELAYHAL-13, OL-1, v3.8 B1–B5, Q3c option C, Stats v2 S1+S2, knowledge S0a, selector amendment v1.8, full-tier oracle repair; zero migration)

- Role-edit hint (`backend/src/routes/tasks.ts`, `backend/src/openapi/spec.ts`, `backend/src/services/TaskManagerDB.ts`, `frontend/src/pages/TaskDetailPage.tsx`, `frontend/src/types/task.ts`, `docs/api.md`; RELAYHAL-13): `GET /tasks/{id}` carries `roleEditAccess {shepherd, verifier}`, computed from the `PATCH /tasks/{id}/roles` door's own checks (scope ceiling, point-stage `shepherd` action, Shepherd-only Verifier rule, the Automation Connector refusal and Account Owner, Project Owner or administrator standing). The Task page enables the Shepherd and Verifier pickers only from this hint and no longer guesses from creator, assignee or operator role; an absent hint disables both.
- Connector option history (`backend/src/utils/descriptorOptionHistory.ts`, `backend/src/services/DescriptorPublishImpact.ts`, `backend/src/services/ServiceRegistry.ts`, `backend/src/routes/services.ts`, `backend/src/mcp/registry.ts`, `cli/relayhall`, `docs/mcp.md`, `docs/services.md`; OL-1): `GET /services/{id}/descriptor/history` and `GET /services/{id}/descriptor/diff` (concealed like the descriptor read), a withdrawn-option catalog built from the immutable descriptor versions, and `PUT /services/{id}/descriptor` (including `?dryRun=true`) answering the previous version, the diff and the impact on holders the caller may read. Every descriptor publish writes a `service.descriptor_publish` audit row with diff counts only. Two read-only MCP tools (`relayhall_service_descriptor_history`, `relayhall_service_descriptor_diff`) bring the MCP tool count from `157` to `159` (`160` with Stats v2 below); CLI `relayhall service options-history` and `descriptor-diff`. The inherited-default check reads the pinned descriptor version's retirement, not the Service status. New real-PostgreSQL suite `npm run test:option-history` (full tier).
- Execution options v3.8 repair (`backend/src/routes/connectors.ts`, `backend/src/services/ConnectorPairingService.ts`, `backend/src/services/TaskRoleProfileService.ts`, `backend/src/services/RolePermissionService.ts`, `backend/src/services/AccessVehicleService.ts`, `backend/src/services/ConnectorSelectabilityClearingService.ts`, `backend/src/utils/executionOptionsPolicy.ts`, `backend/src/utils/executionProfile.ts`): the Automation mark on `POST /connectors/{id}/pairing` is set only by the owning Account, after every pairing refusal (others get `404 CONNECTOR_NOT_FOUND`, nothing written); an implementer Warrant picked in role profiles is validated like the Shepherd and Verifier picks; cleared timeline, audit and feed items no longer carry the previous Warrant id; unassign and selectability clearing also clear the role profile's Warrant and unit inputs. The owner switch `executionChoicesEnforced` now reaches the checks it governs: OFF (default) keeps the warning and `would_refuse` audit, ON refuses not-offered model or effort with `422 MODEL_NOT_OFFERED` / `EFFORT_NOT_OFFERED`.
- Completion authority, Q3c option C (`backend/src/services/TaskCompletionAuthority.ts`, `backend/src/services/TaskManagerDB.ts`, `backend/src/middleware/sharedAuthorization.ts`, `backend/src/mcp/registry.ts`, `backend/src/mcp/toolHumanMetadata.ts`, `cli/relayhall`, `docs/api.md`, `docs/mcp.md`; E1417): a Connector or Agent, an appointed Main included, completes a Task or Subtask only as its assigned Verifier that neither claimed it nor moved it to Review; otherwise `403 TASK_COMPLETION_FORBIDDEN`, and `completionMode=owner` is refused for it. The human Account Owner keeps direct completion from any open state (with a `task.account_disposition` audit row), including creating a Task or Subtask already completed, which is now refused for Connectors and Agents. Three MCP tool descriptions (`relayhall_task_move`, `relayhall_subtask_set`, `relayhall_subtask_create`) say so; no tool added.
- Stats & Analytics v2 S1+S2 (`backend/src/services/StatsAudience.ts`, `backend/src/services/TelemetryProjectionService.ts`, `backend/src/routes/stats.ts`, `backend/src/routes/telemetry.ts`, `backend/src/mcp/registry.ts`, `cli/relayhall`, `docs/cli.md`, `docs/mcp.md`; E1415): the aggregate statistics audience is decided from the authentication — root, an administrator login session or an administrator bearer read the estate, everyone else their own Account; sessions, session detail, presence and coverage stay the caller's own. `GET /stats/subjects` lists the readable Accounts and Groups (MCP `relayhall_stats_subjects_list`, CLI `relayhall stats subjects`). `/telemetry/stats` and `/telemetry/stats/series` take `account`, `group`, `connector`, `model` and `harness` filters, and series adds `by=account` and `by=group` for the estate; an unknown or unreadable Account or Group answers `404 STATS_SUBJECT_NOT_FOUND`. One MCP tool added (`159` to `160`), two telemetry tool descriptions reworded.
- Knowledge Project coverage as an allow-list (S0a; `backend/src/services/` knowledge source and write-door paths): a Project-scoped caller reaches a knowledge source's results only where the source's compartment placement names that Project; anything without a matching placement, or with the placement fields missing, is refused rather than admitted. The board's own knowledge source is not narrowed, and callers with a direct or Group grant are unaffected. Project-only callers see no relayed knowledge until the RelayBrain placement (S0b) is live.
- Knowledge contract schema (`docs/contracts/knowledge-v2/selector-v2.schema.json`, `docs/contracts/knowledge-v2/selector-amendment-v1.8.md`, `backend/src/__tests__/knowledgeSelectorSchemaPin.test.ts`): selector amendment v1.8 pins the RelayBrain S0b schema (sha256 `6fc2835f…b563`): `$defs.compartment` gains optional `kind` and `project`, with `kind: "project"` and `project` required together. No runtime effect in the core.
- Full-tier test repair (`backend/src/__tests__/blueprintGateAuthorityLive.test.ts`, `taskExecutionWarrantVisibilityLive.test.ts`, `verifierProfileConnectorLive.test.ts`, `nonUuidPathIdLive.test.ts`, `f9ToolRegistryLive.test.ts`; card 9b761f09): five real-PostgreSQL oracles brought in line with the ratified v3.8 rules; one header comment in `backend/src/services/RolePermissionService.ts`. No product behaviour change.
- Version truth (`backend/package.json`, `frontend/package.json`, `backend/package-lock.json`, `frontend/package-lock.json`, `deployment/sbom/sbom.*.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): package, lockfile-root, SBOM and example versions move from `1.0.0-beta.189` to `1.0.0-beta.227`. Entries for `v1.0.0-beta.190` through `v1.0.0-beta.226` are not written yet; the next public cut's changelog catch-up covers them.

## [v1.0.0-beta.189] — 2026-11-28

### Public Beta release cut: Core-only version-truth bump and catch-up changelog (E1095; zero migration)

- Version truth and provenance parity (`backend/package.json`, `frontend/package.json`, `backend/package-lock.json`, `frontend/package-lock.json`, `DEPLOYMENT.md`, `docs/build-identity.md`): aligns Core package and lockfile root versions, build-identity fallback examples, and deployment provenance examples to `1.0.0-beta.189` (0 migrations; database schema stays at 187 migrations through `206_private_report_defaults.sql`).
- `CHANGELOG.md` catch-up (`v1.0.0-beta.174` through `v1.0.0-beta.189`): documents RelayBrain knowledge gateway & vault/graph/memory follow-ups, the Blueprints visual builder/validation/delete suite, Permission Map v1.4 Slice 1, Approvals/Permissions/Proxy hardening, Connector & Telemetry performance optimizations, and Security/Docs updates since `v1.0.0-beta.173`.
- MCP model-facing text unchanged from `v1.0.0-beta.188`: `142` MCP tools, `MODEL_FACING_TEXT_DIGEST` pinned.

## [v1.0.0-beta.188] — 2026-11-28

### Permission Map v1.4 Slice 1 and live Blueprint validation in the builder (E1084, E1077; zero migration)

- Permission Map v1.4 Slice 1 (`backend/src/services/AccessMapService.ts`, `backend/src/routes/accessMap.ts`, `backend/src/openapi/accessMap.ts`, `backend/src/services/AccessExplorerService.ts`, `backend/src/utils/objectPageScope.ts`, `frontend/src/pages/AccessMapPage.tsx`, `frontend/src/components/accessMap/accessMapModel.ts`, `cli/relayhall_access_preview.py`, `docs/api.md`, `docs/mcp.md`; E1084): adds read-only, active-only relationship and authority exploration via `GET /api/access-map/neighbours`, `GET /api/access-map/why`, and root-session-only `GET /api/access-map/simulate` (running in `BEGIN TRANSACTION READ ONLY` with a per-caller concurrency cap), enforcing per-object page read scopes, concealment-safe pagination, and label-only non-navigable compartment subjects for Project owners. Adds CLI verbs `relayhall access map`, `why`, and `simulate`, plus 3 MCP tools (`relayhall_access_map_neighbours`, `relayhall_access_map_why`, `relayhall_access_map_simulate`), bringing the MCP tool count from `139` to `142`.
- `BP-VALIDATE` builder UI (`frontend/src/pages/BlueprintBuilderPage.tsx`, `frontend/src/components/blueprints/BlueprintGateInspector.tsx`, `frontend/src/components/blueprints/BlueprintMap.tsx`, `frontend/src/components/blueprints/BlueprintTaskTile.tsx`; E1077): adds debounced live `POST /blueprints/validate` calls in `BlueprintBuilderPage` with indexed element error highlighting on the map, task tiles, and gate inspector.

## [v1.0.0-beta.187] — 2026-11-27

### Telemetry projection fast slice, Antigravity pre-2026-11-18 model fallback, and ChatGPT telemetry gap docs (E1089, E1090, E1050; zero migration)

- Telemetry projection fast slice (`backend/src/services/TelemetryProjectionService.ts`, `backend/src/openapi/spec.ts`, `frontend/src/pages/StatsPage.tsx`, `frontend/src/pages/SessionsPage.tsx`, `frontend/src/utils/telemetryProjection.ts`; E1089 Part 1): merges `stats()` totals, `shortSplit`, and `effortMix` into one `summaryQuery` using `BIT_OR(effort_mask)`, computes `modelMix` and `modelMixByHarness` in one scan, skips `tally` CTE on `sessions()` `offset > 0` pages, bounds concurrent stats queries (`TELEMETRY_STATS_QUERY_CONCURRENCY`), and pauses frontend polling while the browser tab is hidden.
- Antigravity model resolution fix (`cli/relayhall_connector_antigravity.py`, `cli/test_antigravity_collector.py`; E1090): resolves pre-2026-11-18 protobuf field-11 model enums (26-model table) and `lastModel` fallback in Antigravity transcript ingestion.
- ChatGPT harness documentation (`docs/harness-support.md`; E1050): documents the ChatGPT desktop and web telemetry gap and what structured export/hook surfaces would be required.

## [v1.0.0-beta.186] — 2026-11-27

### Skills mobile layout and top-chrome clearance (E1028; zero migration)

- Skills mobile layout fix (`frontend/src/pages/SkillsPage.css`, `frontend/src/components/objectPage/ObjectPageShell.css`, `frontend/src/components/Button.css`, `scripts/mobile-overflow-census.mjs`; E1028): fixes horizontal overflow, top chrome clearance, and link button underline styling on mobile viewports, verified by `mobileOverflow.geometry.test.ts`.

## [v1.0.0-beta.185] — 2026-11-26

### Blueprint delete API, safety guards, and accessible UI (E1026; zero migration)

- Blueprint delete API and UI (`backend/src/routes/blueprints.ts`, `backend/src/services/BlueprintRegistryService.ts`, `backend/src/openapi/blueprints.ts`, `backend/src/utils/connectorHoldClassifier.ts`, `backend/src/utils/scopeMap.ts`, `frontend/src/components/blueprints/BlueprintDeleteDialog.tsx`, `frontend/src/components/blueprints/BlueprintTile.tsx`, `frontend/src/pages/BlueprintsPage.tsx`, `frontend/src/pages/BlueprintBuilderPage.tsx`, `scripts/blueprints-delete-mutations.py`; E1026): adds `DELETE /blueprints/{id}` with instantiation guards (`deleteBlockedReason`, `canDelete`), Connector hold classification, accessibility-tested confirmation dialog, and mutation drill coverage.

## [v1.0.0-beta.184] — 2026-11-26

### Blueprint provenance, author/publisher root separation, and review withdrawal fixes (`BP-FIX`, E1017, E1022, E1024; zero migration)

- Blueprint lifecycle and provenance hardening (`backend/src/services/BlueprintRegistryService.ts`, `frontend/src/pages/BlueprintsPage.tsx`, `docs/blueprints/README.md`, `scripts/blueprints-lifecycle-mutations.py`): stamps `human-authored`, `agent-drafted`, or `imported` provenance server-side via recursive Principal lineage resolution, enforces root-account separation on `publish` actions, preserves `withdraw` and `BP-VALIDATE` behavior, and retires `BlueprintDraftEditor`.

## [v1.0.0-beta.183] — 2026-11-26

### Blueprint validation core, 10 Blueprint MCP tools, and 3 CLI verbs (`BP-VALIDATE`; zero migration)

- `BP-VALIDATE` core (`backend/src/routes/blueprints.ts`, `backend/src/utils/blueprintDocument.ts`, `backend/src/openapi/blueprints.ts`, `backend/src/mcp/registry.ts`, `cli/relayhall_blueprints.py`, `docs/api.md`, `docs/mcp.md`): adds zero-DB `POST /blueprints/validate` with indexed element error codes, adds 10 Blueprint MCP tools (`relayhall_blueprint_validate`, `relayhall_blueprint_create`, `relayhall_blueprint_version_create`, `relayhall_blueprint_draft_edit`, `relayhall_blueprint_capture`, `relayhall_blueprint_import`, `relayhall_blueprint_export`, `relayhall_blueprint_submit`, `relayhall_blueprint_withdraw`, `relayhall_blueprint_ledger`) bringing MCP tools from `129` to `139`, and adds CLI verbs `relayhall blueprint validate`, `edit`, and `ledger`.

## [v1.0.0-beta.182] — 2026-11-26

### Blueprint use-side workflow map, Must fill badges, and tile thumbnails (`BP-USE`, E1017, E1022; zero migration)

- Use-side Blueprint map and thumbnails (`frontend/src/components/blueprints/BlueprintUse.tsx`, `frontend/src/components/blueprints/blueprintUseModel.ts`, `frontend/src/components/blueprints/BlueprintMapThumbnail.tsx`, `frontend/src/components/blueprints/BlueprintTile.tsx`, `frontend/src/components/blueprints/BlueprintParameters.tsx`): adds the interactive use-side workflow map, **Must fill** parameter badges, preview overlays, and mini map thumbnails on Blueprint tiles.

## [v1.0.0-beta.181] — 2026-11-26

### Blueprint human gates, arm Shepherd locks, and target/Reports settings (`BP-GATES`, E1017, E1022; zero migration)

- Blueprint gates and settings (`frontend/src/components/blueprints/BlueprintGateInspector.tsx`, `frontend/src/components/blueprints/BlueprintReportsEditor.tsx`, `frontend/src/components/blueprints/BlueprintMap.tsx`, `frontend/src/pages/BlueprintBuilderPage.tsx`): adds pure-frontend human gate inspection, deterministic Arm/Report key reconciliation, `gate.decider` arm Shepherd locking, and target/Reports configuration in the builder.

## [v1.0.0-beta.180] — 2026-11-26

### Blueprint three-mark parameter wiring, pickers, and references panel (`BP-MARKS`, E1017, E1022; zero migration)

- Blueprint parameter marks (`frontend/src/components/blueprints/blueprintMarks.ts`, `frontend/src/components/blueprints/FieldMarkAdornment.tsx`, `frontend/src/components/blueprints/BlueprintReferencesPanel.tsx`, `frontend/src/components/tasks/TaskForm.tsx`): adds the three-mark parameterization model, inline field adornments and pickers, and the Blueprint references panel.

## [v1.0.0-beta.179] — 2026-11-26

### BlueprintMap and BlueprintBuilderPage canvas (`BP-MAP`, E1017, E1022; zero migration)

- Blueprint builder canvas and map (`frontend/src/components/blueprints/BlueprintMap.tsx`, `frontend/src/components/blueprints/BlueprintTaskTile.tsx`, `frontend/src/components/blueprints/blueprintToMapGraph.ts`, `frontend/src/pages/BlueprintBuilderPage.tsx`, `frontend/src/components/map/useMapCanvasControls.ts`, `frontend/src/components/map/useMapMeasurements.ts`): adds the visual `BlueprintBuilderPage` canvas, `BlueprintMap` node/edge layout, scoped implicit-gate edges, and shared map canvas measurement hooks.

## [v1.0.0-beta.178] — 2026-11-26

### Shared TaskForm and People section extraction (`BP-FORM`, E1017, E1022; zero migration)

- Shared `TaskForm` (`frontend/src/components/tasks/TaskForm.tsx`, `frontend/src/hooks/useTaskFormOptions.ts`, `frontend/src/pages/TaskCreatePage.tsx`, `frontend/src/components/tasks/AccessVehiclePicker.tsx`, `frontend/src/components/tasks/ExecutionProfileEditor.tsx`): extracts the shared `TaskForm` and People section for reuse across task creation and Blueprint authoring, resolving inbox warrants in one `useTaskFormOptions` call and resetting stale service options.

## [v1.0.0-beta.177] — 2026-11-25

### Reports follow Projects amendment (`l52`) and private Report default migration (E1006, E1014, W146; migration 206)

- `l52` Reports project-read amendment (`backend/src/services/AuthorizationService.ts`, `backend/src/migrations/206_private_report_defaults.sql`, `docs/authorization.md`, `scripts/project-task-inheritance-mutations.py`; card a4ee4a62): removes the visibility label conjunct from Project-attached Report reads so a Project reader reads every Report of the Project (`private` labels still close Reports with no Project, and restricted-link guards still apply on every delegated link). Adds additive migration `206_private_report_defaults.sql` (`relayhall_private_report_default` trigger and `reports.visibility DEFAULT 'private'`, bringing Core to 187 migrations).

## [v1.0.0-beta.176] — 2026-11-25

### Unified timeline and event stream follow-up fixes (E394 Slice A leftovers; zero migration)

- Event feed and timeline alignment (`backend/src/routes/phases.ts`, `backend/src/routes/tasks.ts`, `backend/src/services/ChangeRequestService.ts`, `backend/src/services/FeedEventService.ts`, `backend/src/services/PhaseService.ts`, `backend/src/services/TaskAccessService.ts`, `backend/src/services/taskAnalyzer.ts`): resolves Slice A review follow-ups across phase/task access writers, feed event emission, and notifications timeline contract tests.

## [v1.0.0-beta.175] — 2026-11-25

### Claude Code OTLP http/protobuf export, W142 narrow detach controls, and full-tier CI repair (`TEL-2`, `W142`, `P1`; zero migration)

- `TEL-2` `http/protobuf` OTLP relay (`cli/relayhall_connector_relay.py`, `cli/test_connector_relay.py`, `docs/connector-onboarding.md`): switches Claude Code OTel exporter configuration to `http/protobuf`.
- `W142` knowledge repository detach leftovers (`backend/src/services/KnowledgeRepositoryChangeTargets.ts`, `backend/src/__tests__/knowledgeRepositoriesLive.test.ts`, `scripts/knowledge-repository-mutations.py`): completes narrow detach and self-decision lift controls.
- Full-tier CI and test repairs (`.github/workflows/ci-full.yml`, `backend/src/__tests__/notificationActionsOrder.test.ts`, `backend/src/__tests__/taskReportAcceptanceLive.test.ts`, `backend/src/__tests__/c6OAuthAuthorizationServer.test.ts`): repairs action-items ordering tests, report-link lock race checks, and `l37` workflow/DNS checks.

## [v1.0.0-beta.174] — 2026-11-24

### Proxy address-pin precedence over service name (`TRUSTED_PROXY_IPS` / `TRUSTED_PROXY_HOSTS`; zero migration)

- Proxy pin precedence (`backend/src/middleware/loginRateLimit.ts`, `.env.example`, `DEPLOYMENT.md`, `scripts/trust-proxy-address-mutations.py`): pins and documents `TRUSTED_PROXY_IPS` precedence over `TRUSTED_PROXY_HOSTS` service-name resolution in login rate-limiting.

## [v1.0.0-beta.173] — 2026-11-24

### Every Connector in the chain bounds its Agent's Project Reports, a plain IPv4 proxy pin matches the mapped peer, Report reads without JIT (cards a4ee4a62, da3419ee; no migration)

- `l46` every intermediate Connector bounds its Agent's Project Reports (`backend/src/services/AuthorizationService.ts`; card a4ee4a62): the bound-Task Report arm bounded a bound Agent by its root Account only, so an Agent minted under a narrower Connector read Project Reports that Connector cannot. Each intermediate link now applies the two gates the Account gets, built for that link's own authority (own() ∩ parent up to the Account): it must read the Report's Project, and its restricted-link guard applies. A Connector whose own() is `parent` changes nothing; the dormant in-memory twin applies the link's stored own() rules the same way, failing closed.
- First-hop pin fix: a plain IPv4 `TRUSTED_PROXY_IPS` entry matches the IPv4-mapped peer (`backend/src/middleware/loginRateLimit.ts`, `backend/src/middleware/trustProxy.ts`, `.env.example`, `DEPLOYMENT.md`; card a4ee4a62): Node reports the frontend container as `::ffff:x.y.z.w` on the dual-stack listener, so a pin written as the plain IPv4 address never matched and every caller fell back onto the frontend's address (one shared rate-limit bucket; never a forged value). The pin now uses the edge list's parser, so an IPv4 entry also matches its `::ffff:` form. No CIDR or range change; `TRUSTED_PROXY_HOSTS` (the frontend's Compose service name) is the preferred pin.
- `l48` Report list, search and count read without JIT (`backend/src/services/ReportVisibility.ts`, `backend/src/middleware/sharedAuthorization.ts`, `DEPLOYMENT.md`; card da3419ee): the Report narrowing passed PostgreSQL's default JIT thresholds on a seeded board and spent seconds compiling a statement that runs in about 0.1 s. It now runs in one READ ONLY transaction with `SET LOCAL jit = off`, as the Timeline and Access Explorer reads do; the statement is unchanged.
- MCP model-facing text unchanged: no tool description, input schema or server instruction moves, `MODEL_FACING_TEXT_DIGEST` (`backend/src/__tests__/c4McpPostureGate.test.ts`) stays `sha256-7b7f338fc9106d37641959282fbdae7cd98579d77caf54e75d137d6ae5c5b7ee`, and the tool count is unchanged at `129`.

## [v1.0.0-beta.172] — 2026-11-24

### Linked agent sessions on the board, an Agent never reads a Report its parent is refused, the edge proxy trusted by address (cards 5854f0d6, a4ee4a62; no migration)

- `TEL-6` linked agent sessions on the board, Map, Task details, Sessions and Stats (`frontend/src/hooks/useTaskSessionActivity.ts`, `frontend/src/components/tasks/TaskCard.tsx`, `frontend/src/components/tasks/TaskAgentSessionsPanel.tsx`, `frontend/src/components/map/MapView.tsx`, `frontend/src/pages/SessionsPage.tsx`, `frontend/src/pages/StatsPage.tsx`; card 5854f0d6): each surface runs one `GET /tasks/session-activity` loop (30 s poll, paused while the page is hidden, batches of 100). A Kanban card shows the session line (count, products, token spend, or the stale nudge) on In Progress, and on Review or Stuck while a session is active; a Map tile shows a liveness dot and the active count; Task details gain "Agent Sessions & Spend"; Sessions shows adapter health per source with Duration, All tokens and Linked Tasks; Stats shows adapter health and all tokens per provider. Frontend only, reading the routes shipped in beta.167.
- `l42` an Agent never reads a Report its parent Account is refused (`backend/src/services/AuthorizationService.ts`; card a4ee4a62): the bound-Task arm checked only that the parent Account reads the Project, so an Agent bound to any Task in a Project read that Project's non-private Reports linked to a restricted Task or to a Task in a confidential Phase. The arm now applies the parent Account's own restricted-link guard, so authority is own ∩ parent's on the Report list, search, count, point read, the Project and Task Briefs, the Task Report list and MCP `relayhall_report_search`, `relayhall_report_get` and `relayhall_task_report_list`. The bound Task's own links get no exemption. Every other arm is unchanged.
- `W140(d)` the edge proxy is trusted by address, not by hop count (`backend/src/middleware/trustProxy.ts`, `backend/src/server.ts`, `frontend/nginx.conf`, `docker-compose.yml`, `.env.example`, `DEPLOYMENT.md`; card a4ee4a62): with the new deployment setting `TRUSTED_EDGE_PROXY_IPS` (comma-separated exact addresses), the hop count becomes a ceiling and a forwarded hop is believed only when it names a configured edge, so a direct caller can no longer choose its rate-limit bucket, login throttle key or audit address with a forged `X-Forwarded-For`. Unset or empty, `trust proxy` is the hop count exactly as before. The scoped notification door now appends `X-Forwarded-For` and sends `X-Real-IP` like every other proxied location.
- MCP model-facing text unchanged: no tool description, input schema or server instruction moves, `MODEL_FACING_TEXT_DIGEST` (`backend/src/__tests__/c4McpPostureGate.test.ts`) stays `sha256-7b7f338fc9106d37641959282fbdae7cd98579d77caf54e75d137d6ae5c5b7ee`, and the tool count is unchanged at `129`.

## [v1.0.0-beta.171] — 2026-11-24

### Step-up grace and batch approval (both off), one Administration area, CodeMap v2 core contract, faster Report search and reads (cards 0ea090b2, 94e78d19, 9c73ea38, da3419ee, 9b761f09; migrations 202, 204, 205)

- Step-up grace window and batch approval, shipped switched off (`backend/src/utils/stepUpGrace.ts`, `backend/src/services/ApprovalService.ts`, `backend/src/routes/auth.ts`, the approvals hub and migration `204_step_up_token_provenance.sql`; card 0ea090b2): with `RELAYHALL_STEP_UP_GRACE` on, `POST /auth/step-up {method:'grace'}` mints one derived token to approve a low-risk (class L) approval within 120 s of an interactive approval sign-in by the same Account, session and device; it never chains. With `RELAYHALL_APPROVAL_BATCH` on, one sign-in approves a manifest of at most 10 class L or B approvals, each as shown (a changed approval answers `409 APPROVAL_CHANGED_SINCE_SHOWN`), from a batch review page that is never framed. Both switches default to off and the boot audit records their state; every change target now declares its class (L 2, B 21, H 55) and whether it is destructive, and an unknown target reads as H. Migration 204 adds token provenance columns to `step_up_tokens` and `step_up_auth_time` to `sso_authentication_requests`.
- `ADM-S3` the Access manager is split (`frontend/src/pages/AccessManagerPage.tsx`, `frontend/src/pages/PrincipalsPage.tsx`, `frontend/src/pages/AccessReviewPage.tsx` and migration `205_admin_area_menu_paths.sql`; card 94e78d19): Agents and warrants live at `/settings/agents`, Access review at `/admin/access-review`, the Identity providers editor and Directory bindings on Directory, and Group roles on Groups. The Identities directory sits behind the same guard it had in Settings. `/settings/access-manager` stays as an alias: `?approval=` opens the approvals hub's drawer and any other visit lands on Agents and warrants. Access review and Agents and warrants show "could not be loaded" with Retry when the identity read fails, and mount no panel meanwhile. Migration 205 moves four stored menu paths and renames one menu label (data only, each update guarded on its old value).
- `ADM-S4` Plugins under Administration (`frontend/src/pages/AdminPage.tsx`, `frontend/src/pages/AdminPluginsPage.tsx`, `frontend/src/pages/PluginSettingsPage.tsx` and `frontend/src/components/Sidebar.tsx`; card 94e78d19): plugin administration and the deployment plugin settings move to `/admin/plugins`; Settings keeps only personal pages, and an old deployment-setting link is redirected there. The sidebar shows one Administration link above Settings, offered from the board's answers.
- `W139` the plugin-admin question writes no denied row (`backend/src/routes/pluginAdmin.ts`; card 94e78d19): a dashboard login session refused at `GET /plugin-admin` gets the same `403` but no denied audit row, so an ordinary dashboard load no longer writes one. Bearer refusals and every refusal of the per-plugin reads and writes are audited as before.
- `CM-1` CodeMap v2 core contract (`backend/src/services/KnowledgeRepositoryService.ts`, `backend/src/services/KnowledgeRepositoryChangeTargets.ts`, `backend/src/openapi/spec.ts`, `docs/api.md` and migration `202_codemap_cq2_cq3_contract.sql`; card 9c73ea38): a repository registration binds an Owner, a Project and 1 to 32 Groups in one act, with a branch policy; forge hosts and credentials carry their provider; `POST /knowledge-repositories/:id/rebuild` sits behind step-up and a new `knowledge.repository_rebuild` change target (class H); `POST /forge-credentials/:id/discover` is gated by who may use the credential; `/code-map/*` reads conceal first and then answer `503 CODEMAP_EXTENSION_NOT_ENABLED` until the extension ships. A Steward detaches only its own Group's attachment (W142). Migration 202 adds the new columns, the sync-state table and the 78th approval target.
- Report search matches the text once (`backend/src/services/ReportManager.ts`; card da3419ee): `GET /reports?q=` and `relayhall_report_search` matched each body in the candidate read, the count and the page; the count and the page now reuse the candidate ids. Ids, order and totals are unchanged.
- Report reads behind a restricted Task are cheaper (`backend/src/services/AuthorizationService.ts`; card da3419ee): the guard builds the linked Task ids from the Report's own links and joins Tasks on their key. The readable Report set is unchanged.
- The owner action queue lists items in the Action Center's order (`backend/src/services/NotificationActionsService.ts`; card 9b761f09): two items from the same millisecond no longer swap places.
- Access Explorer verdict timeout for its live suite only (`backend/src/services/AccessExplorerService.ts`; card 9b761f09): a test-only override, honoured only under `NODE_ENV=test`; production keeps 5 s.
- MCP model-facing text unchanged: no tool description, input schema or server instruction moves, `MODEL_FACING_TEXT_DIGEST` (`backend/src/__tests__/c4McpPostureGate.test.ts`) stays `sha256-7b7f338fc9106d37641959282fbdae7cd98579d77caf54e75d137d6ae5c5b7ee`, and the tool count is unchanged at `129`.

## [v1.0.0-beta.170] — 2026-11-23

### Claude Code telemetry through a loopback relay, Skill review links to the Version page, and Administration that recovers from a failed identity read (cards dac2ca71, a27caef5, 5f1e5cdb, e0d9c82a, 7cd79040; zero migration)

- `TEL-2` Claude Code telemetry through the connector, Claude half (`cli/relayhall_connector_relay.py`, `cli/relayhall_connector.py`, `cli/relayhall_connector_ring.py`, `docs/connector-onboarding.md` and `docs/cli.md`; card dac2ca71): `relayhall connector telemetry on [--port] | off | status` for Claude Code. `on` writes four managed keys into the `env` of the Claude Code settings file and points the export at a standing relay on `127.0.0.1` that answers only one secret path, takes JSON or protobuf up to 4 MiB, holds no spool and forwards to `POST /api/telemetry/otlp/v1/logs` under the connector's own credential at most once every 5 s. A foreign `OTEL_*` or `CLAUDE_CODE_ENABLE_TELEMETRY` key is refused by name and nothing is changed; prompt text is never exported; `off` removes exactly what `on` wrote. A running connector daemon notices a later `on`, `off`, port change or ring enable and stops, and its task starts it again in the new shape. Every ring run strips `OTEL_*` and `CLAUDE_CODE_ENABLE_TELEMETRY` from the harness environment in any letter case, and a Claude Code run gets a `--settings` file that switches its own telemetry off, so a run never exports twice. Ring envelopes carry the run's Task id under `rh.ai.telemetry/1.2` only to a board that accepts it. Codex, VS Code and Antigravity answer "not yet supported" and change nothing.
- `SK-S3` Skill review links open the Version page (`backend/src/services/NotificationActionsService.ts`, `frontend/src/components/approvals/ApprovalsQueue.tsx` and `frontend/src/components/notifications/timeline.ts`; card a27caef5): a Skill review item on the caller's own Action Center list, over REST and `relayhall_action_items_list`, links `/skills/<id>/versions/<n>` when its detail carries the version; an item whose detail is concealed or dropped keeps `/skills?skill=<id>`. The approvals hub links the Version page the same way, and a Skill row in the timeline links `/skills/<id>`.
- `ADM-S1` follow-up, a failed identity read no longer refuses Administration (`frontend/src/pages/AdminPage.tsx`, `frontend/src/hooks/useAdminAudience.ts` and `frontend/src/hooks/usePrincipals.ts`; card 5f1e5cdb): one failed `/principals/me` read (a `429`, a `5xx` or no answer) used to leave every `/admin` page on the refusal for good. Administration now shows "Administration could not be loaded. Please try again." with Retry, mounts no page or menu meanwhile, and asks again on its own at most twice (after 1 s and 3 s, never sooner than `Retry-After`, and not at all past 60 s). The Approvals, Action Center, Access manager, Access grants, Appearance, New Skill and Skill draft pages show the same kind of failure state with Retry instead of a refusal sentence.
- `K11` `/skills` is reserved for the dashboard (`backend/src/services/PluginLoader.ts`, `backend/src/services/PluginHostContract.ts` and `docs/plugin-development.md`; card e0d9c82a): plugin authors, a plugin manifest whose `ui.routes[].path` is at or under `/skills` is now refused at load with `PLUGIN_UI_ROUTE_RESERVED`, the same as `/admin` and `/settings`. `/skillset` and `/my-skills` stay free.
- Mobile overflow census and a node scripts gate (`scripts/mobile-overflow-census.mjs`, `.github/workflows/ci.yml`, `.gitea/workflows/ci.yml` and `scripts/ci-gate-steps.txt`; card e0d9c82a): the census script parses again, and the repository contract job gains "Validate node scripts", which runs `node --check` on every `scripts/*.mjs` and fails when there is none.
- `SK-S1` file modes (`frontend/src/components/objectPage/`; card 7cd79040): the eight object page shell files added as executable now have mode `100644`; their content is unchanged.
- MCP model-facing text unchanged: no tool description, input schema or server instruction moves, `MODEL_FACING_TEXT_DIGEST` (`backend/src/__tests__/c4McpPostureGate.test.ts`) stays `sha256-7b7f338fc9106d37641959282fbdae7cd98579d77caf54e75d137d6ae5c5b7ee`, and the tool count is unchanged at `129`.

## [v1.0.0-beta.169] — 2026-11-23

### Skills as full pages on a shared object page shell, one Administration area, and the over-budget delete refetch scoped to Project readers (cards 7cd79040, e0d9c82a, 5f1e5cdb, 94e78d19, e2362ec9; zero migration)

- `SK-S1` One shared object page shell, with the Project page on it (`frontend/src/components/objectPage/`, `frontend/src/pages/ProjectDetailPage.tsx`, `frontend/src/components/projects/ProjectDetailView.tsx` and `frontend/src/utils/projectRoutes.ts`; card 7cd79040): `ObjectPageShell` draws the header, the section navigation and the content region, moves focus to the heading and sets the document title on every section change; `useObjectPageLoader` answers a concealed `400`, `403` or `404` point read with the same "not found" page and makes no request for an invalid id. The Project page reads the same address and shows the same texts; its header row now wraps on a narrow screen instead of shrinking its buttons.
- `SK-S2` Skills are full pages (`frontend/src/pages/SkillDetailPage.tsx`, `frontend/src/pages/skill/`, `frontend/src/pages/SkillCreatePage.tsx`, `frontend/src/utils/skillRoutes.ts` and `frontend/src/components/skills/`; card e0d9c82a): `/skills/:id` with Overview, Versions and Access & sharing sections, `/skills/:id/versions/:versionNumber`, `/skills/:id/draft` and `/skills/new`, all behind the Skills feature flag. The Skill pop-up is gone; `?skill=<full id>` replaces itself with the Skill's own address, and any other `?skill=` value or malformed id shows "Skill not found" without a request. Write, publish and administration controls follow the server's own ceilings, and no Skill address offers Delete. No backend source change.
- `ADM-S1` One Administration shell (`frontend/src/pages/AdminPage.tsx`, `frontend/src/config/adminNavigation.ts`, `frontend/src/config/adminRoutes.tsx`, `frontend/src/config/guardedChildRoutes.tsx`, the frontend nginx configuration and `backend/src/services/PluginLoader.ts`; card 5f1e5cdb): `/admin` with an overview and generated, guarded children; Directory and Groups move to `/admin/directory` and `/admin/groups`, and `/directory` and `/groups` stay as aliases that keep the query and the fragment. A hidden page, an empty `/admin` and a made-up `/admin/x` show the unknown-path page. A plugin manifest whose `ui.routes[].path` is at or under `/admin` or `/settings` is refused with `PLUGIN_UI_ROUTE_RESERVED`. The Access surface catalogue oracle now checks every key against its entry's path.
- `ADM-S2` Identities, Access grants, Services and Appearance move into the Administration area (`frontend/src/App.tsx`, `frontend/src/config/adminNavigation.ts`, `frontend/src/config/settingsNavigation.ts`, `frontend/src/config/settingsRouteAliases.ts`, `backend/src/services/KnowledgeSourceRegistration.ts`, `setup.sh` and `docs/`; card 94e78d19): `/admin/identities`, `/admin/access`, `/admin/services` and `/admin/appearance`, each behind the gate it had in Settings, unchanged. `/settings/principals`, `/settings/access`, `/settings/services`, `/settings/appearance`, `/principals` and `/appearance` are aliases that keep the query and the fragment, so every published link still lands. The Identities heading now matches its menu label, and the knowledge-source registration grant step, `setup.sh` and the docs name the new addresses. Published server values (`surface: '/settings/access'` and the Services notification link) are unchanged and resolve through the aliases.
- `W135-B` The over-budget delete refetch reaches only Project readers in multi-replica mode (`backend/src/services/websocket.ts`, `backend/src/services/realtimeTransport.ts` and `backend/src/services/TaskManagerDB.ts`; card e2362ec9): past 100 pre-delete readers the cross-pod `task.deleted` envelope now carries the Task's Project id, and each receiving pod sends the id-less `{ "type": "task.deleted" }` frame only to a connected principal that can read that Project. An envelope without a Project id reaches no socket. The frame never carries a Task id, the under-100 per-id path is unchanged, and the single-replica path is unchanged.
- MCP model-facing text unchanged: no tool description, input schema or server instruction moves, `MODEL_FACING_TEXT_DIGEST` (`backend/src/__tests__/c4McpPostureGate.test.ts`) stays `sha256-7b7f338fc9106d37641959282fbdae7cd98579d77caf54e75d137d6ae5c5b7ee`, and the tool count is unchanged at `129`.

## [v1.0.0-beta.168] — 2026-11-22

### Task filters kept across navigation, gateway path ids refused before configuration checks, and full-tier drill and live-suite repairs (cards 20242a20, 86508d90; zero migration)

- `MINE-FILTER` Mine, the Assignee choice and the Verifier filter are kept across navigation (`frontend/src/pages/TasksPage.tsx`, `frontend/src/pages/TasksPage.filterPersist.test.tsx` and `frontend/src/pages/TasksPage.filterPersistLoading.test.tsx`; card 20242a20): the Tasks page now stores "Mine", the Assignee select, "Unassigned" and "Without a usable Verifier" with the Project and search filters it already kept, and restores each only in its own shape (`=== true`, a non-empty handle; one Assignee choice, Mine before a handle before Unassigned). A restored Assignee choice is judged once identity has loaded: a handle no longer in the principal directory falls back to "Any assignee" and a stored Mine with nobody signed in falls back to off; a failed lookup changes nothing. Clear All still clears all four.
- `GATEWAY-4XX` Malformed gateway and identity-link path ids answer `400 INVALID_ID` before the hand-off origin and border checks (`backend/src/routes/gateway.ts`, `backend/src/routes/identityLinks.ts`, `backend/src/__tests__/nonUuidPathIdLive.test.ts` and `scripts/non-uuid-path-id-mutations.py`; card 86508d90): both routers validate `:id` with `router.param`, so `POST /gateway/verifications/{id}/approve-browser` no longer answers `503 HANDOFF_ORIGIN_UNCONFIGURED`, and the other path-id routes no longer answer `503 GATEWAY_BORDER_DISABLED`, for a non-UUID id. Authentication still comes first (an anonymous caller gets `401` on every route of both routers), a well-formed id gets the same answer as before, and authorization is unchanged. The non-UUID path-id live census also gains the `GET /tasks/{id}/sessions` row added in beta.167, and its drill gains two live mutants.
- `K8S-NOTIFY` Test-only: the cross-pod LISTEN/NOTIFY live suite scopes its pre-delete readers to its own principals (`backend/src/__tests__/k8sRealtimeListenNotifyLive.test.ts` and `backend/src/services/websocket.ts`): on a shared full-tier database with more than 100 readable principals the delete was sent in the designed over-budget shape without an id, so the suite timed out. Both pod wirings now run the real default pre-delete query and keep only the suite's own principals, the suite asserts that the query ran, and it prints one `k8sNotify precheck` count line. `queryDefaultPreDeleteCandidates` is now exported; there is no runtime change.
- `DRILL-ANCHOR` Test-only: drill anchors re-pointed past the beta.166 gateway border (`backend/scripts/dashboard-authorization-mutation-drill.ts` and `scripts/authority-edit-mutations.py`): the dashboard authorization drill's M13 and M18 now span the two gateway joins and slug columns in the Report reads, and the authority-edit drill's C-2 names the widened bearer auth signature. The protections they test are unchanged; each mutant still reddens its declared controls.
- MCP model-facing text unchanged: no tool description, input schema or server instruction moves, `MODEL_FACING_TEXT_DIGEST` (`backend/src/__tests__/c4McpPostureGate.test.ts`) stays `sha256-7b7f338fc9106d37641959282fbdae7cd98579d77caf54e75d137d6ae5c5b7ee`, and the tool count is unchanged at `129`.

## [v1.0.0-beta.167] — 2026-11-22

### TEL-1 session-to-Task linkage (`201`), keyed bulk archive retry (`203`), TEL-4a Antigravity sessions collector and SK-FIX Share layer (rulings E960, E961, E964; cards dac2ca71, 2bc7b303, 5ff1b997; migrations 201 and 203)

- `TEL-1` Session-to-Task linkage, `rh.ai.telemetry/1.2` and honest adapter health (`201_task_session_telemetry.sql`, `backend/src/services/SessionTaskLinkService.ts`, `backend/src/services/TaskAttributionAuthorityService.ts`, `backend/src/services/TaskSessionActivityService.ts`, `backend/src/services/McpSessionTelemetry.ts`, `backend/src/services/Telemetry*.ts`, `backend/src/routes/tasks.ts`, `backend/src/routes/telemetry.ts`, `backend/src/mcp/registry.ts`, `backend/src/openapi/spec.ts`, `cli/relayhall`, `docs/observability.md` and unit/live suites; ruling E961, cards dac2ca71 / 5854f0d6): adds additive migration `201` (one table `session_task_links` with three indexes, written only by the MCP action log door (`mcp_read` / `mcp_write`) and by attribution-gated envelope `correlation.task_ids` (`envelope_correlation`), swept with a receipt at the telemetry event retention bound). Envelope minor 2 adds `correlation.task_ids` (at most 16 canonical UUIDs) and `parent_session_id`; a bound Agent may name only its own Task and a Connector only Tasks its selector covers, checked before the Tier-0 policy. New reads `GET /tasks/session-activity`, `GET /tasks/{id}/sessions` and `GET /telemetry/adapter-health`, `linkedTasks` on `GET /telemetry/sessions` (dropped once the viewer loses read on the Task), CLI `task-session-activity` and `task-sessions`.
- `L4b` Keyed bulk archive retry (`203_task_bulk_archive_retry.sql`, `backend/src/middleware/idempotency.ts`, `backend/src/routes/tasks.ts`, `backend/src/services/TaskManagerDB.ts`, `backend/src/mcp/registry.ts`, `backend/src/openapi/spec.ts`, `cli/relayhall`, `frontend/src/pages/TasksPage.tsx`, `frontend/src/utils/bulkArchiveFailure.ts`, `docs/api.md`, `docs/mcp.md`, `docs/cli.md` and unit/live suites; ruling E960 item 3, card 2bc7b303): adds additive migration `203`, which restates the two retry-contract CHECKs (`operation_idempotency_operation_policy`, `operation_idempotency_operation_scope`) from `193` plus the credential-scoped operation `task.bulk.archive` (replay `return`); no table, row or column changes. `POST /tasks/bulk-archive` takes an `Idempotency-Key`; a same-key retry of the same body re-checks every Task under current authority, reports the Tasks already archived as `carried: true` and archives only the rest (`Retry-Resumed: true`); a changed body is `IDEMPOTENCY_KEY_REUSED`. Every answer carries `readBack { checked, clean, drift }`. The MCP tool requires `idempotencyKey`, the CLI sends or mints one and prints the read-back, and the dashboard retries a batch once with the same key.
- `TEL-4a` Antigravity sessions collector (`cli/relayhall_connector_antigravity.py`, `cli/relayhall_connector.py`, `cli/test_antigravity_collector.py` and `docs/connector-onboarding.md`; ruling E961 TQ2 A, card dac2ca71): CLI only, no backend change. Only an allowlist of each complete transcript line leaves the machine, with deterministic event ids, and `task_ids` / `parent_session_id` are sent only when the board's discovery says `acceptedMinor >= 2`. No daemon, port or hub file is read: every Antigravity account posts the `unsupported` quota row and `quotaMode` `local-daemon-rpc` is refused (`QUOTA_MODE_UNAVAILABLE`).
- `SK-FIX` Share opens above the Skill pop-up (`frontend/src/components/access/ShareDialog.css`, `frontend/src/components/skills/SkillDetailModal.tsx`, `frontend/src/components/skills/SkillDetailModal.css`, `frontend/src/pages/SkillsPage.tsx`, `frontend/src/styles/variables.css`, `scripts/authority-edit-frontend-mutations.py` and UI suites; card 5ff1b997): the Share backdrop moves to the sheet layer token, a share change re-reads the open Skill instead of closing the pop-up, and the Skill header labels wrap without breaking inside a word.
- MCP model-facing digest moved: TEL-1 adds 2 read tools (`relayhall_task_session_activity_list`, `relayhall_task_sessions_get`; `129` total tools), and L4b rewrites the `relayhall_task_archive_bulk` description (it names the read-back, requires `idempotencyKey` and states what a same-key retry acts on). `MODEL_FACING_TEXT_DIGEST` (`backend/src/__tests__/c4McpPostureGate.test.ts`) moves from `sha256-8dd28093576985a65eb62eada8ec058cbaee110cd6e5b1a792fd3f718ac3ca27` to `sha256-7b7f338fc9106d37641959282fbdae7cd98579d77caf54e75d137d6ae5c5b7ee`; back-digests are taken with the two TEL-1 tools removed and the earlier bulk-archive description restored.

## [v1.0.0-beta.166] — 2026-11-21

### F8 messaging gateway core contract (`199`, `200`) and TEL-3 connector collector fixes (rulings E944, E961; cards 86508d90, dac2ca71; migrations 199–200)

- `F8` Messaging gateway core contract and plugin border (`199_gateway_core_contract.sql`, `200_gateway_change_targets.sql`, `backend/src/services/gateway/*`, `backend/src/services/GatewayChangeTargets.ts`, `backend/src/services/identity/IdentityLinkService.ts`, `backend/src/routes/gateway.ts`, `backend/src/routes/identityLinks.ts`, `backend/src/middleware/auth.ts`, `backend/src/middleware/sharedAuthorization.ts`, `backend/src/mcp/*`, `backend/src/openapi/spec.ts`, `cli/relayhall`, `GatewayBorderPanel.tsx`, `LinkedChatIdentitiesPanel.tsx`, `GatewayVerifyPage.tsx`, `docs/gateway-border.md` and unit/live/security suites; ruling E944, card 86508d90): adds additive migrations `199` (gateway installations, venue bindings, verification challenges, event de-duplication and on-behalf-of credentials, plus gateway columns and constraints on identity links, audit events, Task stream entries and Reports) and `200` (the gateway change-request targets, 73 to 77 approval target types), the gateway installation, venue clearance, identity-link verification and on-behalf-of services with a fail-closed two-link authorization intersection on REST and `/mcp`, and the dashboard, CLI, REST/OpenAPI and MCP surfaces for them. A gateway Service `rh_` key is refused inside `acceptPrincipalKey` on every door except the gateway control endpoints and the MCP envelope (`403 GATEWAY_OBO_CREDENTIAL_REQUIRED`; the `/events/ws` upgrade, CLI hand-off requester and OTLP ingress included). The gateway is inert until a gateway installation is bound, which is an owner root act.
- `F8` Gateway pre-bind fixes are included (`backend/src/services/gateway/*`, card 86508d90): `confirm_link` confirms only the named challenge; token acceptance and mint cross-check subject, link, installation, workspace and source credential; mint and confirm audit rows name the gateway as actor with the human in metadata; a root source credential no longer passes work-plane scopes, the result is capped at the 7-scope gateway ceiling, and a token dies when the owning Account is not live.
- `TEL-3` Connector collector fixes (`cli/relayhall_connector_collector.py`, `cli/relayhall_connector_trust.py`, `cli/relayhall_connector_proc.py`, `cli/test_connector_collector.py`, `cli/test_connector_trust.py` and `docs/connector-onboarding.md`; ruling E961 TQ3 A, card dac2ca71): every harness event names a product; Claude usage with no readable window refuses `QUOTA_WINDOWS_UNAVAILABLE`; `matchActiveAccount` reads only the signed-in registered Claude account (others are `ACCOUNT_SWITCHED_INACTIVE`); a failed snapshot keeps a prior reading only when it satisfies the reported-iff-windows rule. CLI trust code changed: when no per-user Codex copy matches, the Store package binary runs behind every provenance check (registration, both signatures, manifest, block map, its own bytes), recorded as `runtimeFallback: "package-binary"`; an OS access denial starting it is `RUNTIME_COPY_STALE`.
- MCP model-facing digest moved: F8 adds 5 tools (`relayhall_gateway_verify_identity`, `relayhall_gateway_confirm_link`, `relayhall_gateway_access_check`, `relayhall_gateway_execute`, `relayhall_identity_links_list`); `MODEL_FACING_TEXT_DIGEST` (`backend/src/__tests__/c4McpPostureGate.test.ts`) moves from `sha256-4c74366db8c87dd8ecf748ed5221d2af65fac9b81108765b3701bcbd0cf8569b` to `sha256-8dd28093576985a65eb62eada8ec058cbaee110cd6e5b1a792fd3f718ac3ca27`; back-digests are taken with the five tools removed.

## [v1.0.0-beta.165] — 2026-11-21

### Test and drill repairs only, no product change: full-tier drift repair for run 8680 (machinery queue 9b761f09; zero migration)

- Test and drill repairs only, no product change: full-tier drift repair for run 8680 (X3/X3b E299 F3 negative, X1 count, 24 re-anchored mutation anchors in 9 scripts, GQ3 declared in the shared-writer drill, two live-suite test fixes) (`backend/src/__tests__/changeRequestsLive.test.ts`, `backend/src/__tests__/knowledgeSourceAccessLive.test.ts`, `backend/src/__tests__/idempotencyContract.test.ts` and `scripts/*-mutations.py`): `X1` counts the elements the read-back compared and digested, the Project owner's implicit grants included; `X3` asserts the full shipped list and new `X3b` proves an owner outside the selection ships no `system:project-owner` row, with a positive twin; the drills whose anchor lines were rewritten are re-anchored onto the current sites (each mutant compiles and is killed by a declared test), and declared must-fail sets gain the tests added after their drills.

## [v1.0.0-beta.164] — 2026-11-21

### Steward refusal audit rows (`F2` (a)+(c)) and server-side Principal directory paging (`F11`) on all four planes (cards 2fabebec, 419b1909; zero migration)

- `F2` (a)+(c) Steward refusal audit rows name the manager role and a UUID owner only (`backend/src/routes/groups.ts`, `backend/src/services/GroupOwnerStewardTransfer.ts`, `backend/src/__tests__/lensesGatesLive.test.ts` and `backend/src/__tests__/groupOwnerReaderRegister.test.ts`; card 2fabebec, subtask 2085328): denied `group.steward_appoint` rows written by `POST /groups/:id/managers` record `role: 'manager'` (the role that route appoints by definition) instead of `null` or a refused body `role`, and the one writer of a steward transfer's denied row records the requested owner only as a lowercase principal UUID (a non-UUID string is recorded as `null`, never as raw text); no refusal status, code or error body changes.
- `F11` Server-side paging for `GET /principals` on dashboard, MCP, CLI and REST/OpenAPI (`backend/src/services/PrincipalService.ts`, `backend/src/routes/principals.ts`, `backend/src/openapi/spec.ts`, `backend/src/mcp/registry.ts`, `cli/relayhall`, `frontend/src/hooks/usePrincipals.ts`, `frontend/src/pages/PrincipalsPage.tsx`, `docs/api.md`, `docs/mcp.md`, `docs/cli.md`, `scripts/group-principal-mutations.py` and unit/parity/UI/CLI suites; card 419b1909, subtask 2085330): adds optional `limit` (`1`–`200`), `offset` or keyset `cursor` over (`kind`, `handle`) answering one page in the `GET /grants` envelope plus `offset` (`pagination { limit, offset, sort, returned, total, hasMore, nextCursor }`), read under the same visibility filter as the unpaged list so `total` counts only principals the caller may list; without paging parameters the legacy unbounded list is unchanged; malformed values, unissued cursors and `cursor` + `offset` answer `400 INVALID_QUERY_VALUE`. `relayhall principals` gains `--limit`, `--offset | --cursor` and `--json`; the Identities page follows `nextCursor` at `limit=200` and shows the server total.
- MCP model-facing digest moved: `relayhall_principal_list` description (`MODEL_FACING_TEXT_DIGEST`, `backend/src/__tests__/c4McpPostureGate.test.ts`) now says the board pages the directory; back-digests are taken with the earlier description restored.

## [v1.0.0-beta.163] — 2026-11-20

### My Connections row badge layout fix (`UI-1`) and Project object-access self-inheritance suppression (`UI-2`) (zero migration)

- `UI-1` Separate My Connections row badge grid-areas (`frontend/src/pages/MyConnectionsPage.tsx`, `frontend/src/pages/MyConnectionsPage.css` and `frontend/src/pages/MyConnectionsPage.test.tsx`): prepends `conn-item-cap` as the object-cap badge's leading class and assigns `.conn-item-row > .conn-item-cap` its own `cap` grid-area on desktop (`"title meta cap state"`) and wrapped mobile row (`<= 640px`, `"title state" "cap cap"`), eliminating the `grid-area: state` overlap with `.conn-status`.
- `UI-2` Omit self-referential project inheritance banner on Project access reads (`backend/src/services/ObjectRoleService.ts`, `backend/src/__tests__/objectRoleSharing.test.ts` and `backend/src/__tests__/objectRoleSharingLive.test.ts`): guards `inheritedSummary` with `meta.projectId && meta.objectType !== 'project'` so `GET /api/object-access/project/:id` returns `inheritedSummary: null` while child `phase`, `task` and `report` snapshots continue to report parent Project inheritance.

## [v1.0.0-beta.162] — 2026-11-20

### Unified sharing UX & delegated object roles (`197`) and D1 Option A2 Connector per-object cap & OAuth-A default (`198`) (rulings E744, E945, E950; cards fce79f19, 33329326; migrations 197–198)

- `Unified Sharing UX` Delegated object roles and unified Share dialog (`197_unified_object_role_grants.sql`, `ObjectRoleService.ts`, `AuthorizationService.ts`, `AuthorizationRepository.ts`, `sharedAuthorization.ts`, `KnowledgeLifecycleExporter.ts`, `routes/objectAccess.ts`, `routes/accessExplorer.ts`, `routes/blueprints.ts`, `mcp/registry.ts`, `ShareDialog.tsx`, `ShareButton.tsx`, `SearchableMultiSelect.tsx`, `BlueprintOwnerPanel.tsx`, `ProjectDetailView.tsx`, `cli/relayhall_object_access.py` and unit/live/security suites; ruling E950, card fce79f19): adds additive `object_role_grants` (`admin` / `manager` / `user` across `project`, `phase`, `task`, `report`, `skill`, `blueprint`) and `blueprints.owner_principal_id` without touching legacy `grants`, wires read-only MCP tool `relayhall_access_object_get` (`122` total tools), exposes `/api/object-access/*` and `/api/access-explorer/*` snapshot/preview/grant endpoints (dashboard/CLI only for mutations, preserving self-grant and cross-Account concealment guards), dispatches `publishProjectAuthorityChanged` for multi-replica `/ws` invalidation parity, and splits `/projects/:id/access` into `Access & sharing` and `Capabilities`.
- `D1-A2` Connector per-object capability caps & fail-closed OAuth-A default (`198_connector_object_cap_target.sql`, `OwnConnectorsService.ts`, `IdentityAndConnectorChangeTargets.ts`, `AuthorityEditExecutor.ts`, `AccessVehicleService.ts`, `OAuthAuthorizationService.ts`, `routes/principals.ts`, `utils/changeTargetTable.ts`, `MyConnectionsPage.tsx`, `ChangeRequestDetail.tsx`, `cli/relayhall` and unit/live/UI/CLI suites; rulings E744, E945, card 33329326): restates `approvals_target_type_check` to `73` target types adding `'connector.object_cap'`, supports optional `own_expression.objects` caps on non-Main registry and `oauth:%` Connectors via `PATCH /api/principals/me/connectors/:id` (stored session + `connector.object_cap.widen` step-up) and `connector.object_cap` change requests, resolves `AccessVehicleService.resolveChainForTask` through `rulesCoveredWithCoordinates` SQL lookup, atomically restores `objects: 'parent'` with `previousObjectCap` audit on Main appointment, and preserves fail-closed `objects: []` on initial OAuth consent while retaining configured caps across re-consent.

## [v1.0.0-beta.161] — 2026-11-20

### Outbound OTLP/HTTP JSON telemetry export, sealed attachment search hits & CSP-safe preview, multi-replica `/ws` LISTEN/NOTIFY & readiness probes, and Project-scoped Report access Compose activation (rulings E537, E943, E947, E950; cards 097c9b79, d22f5519, 82ceab15, eeb383da, f2437acd; no migration)

- `TW1d` Outbound OTLP/HTTP JSON telemetry export (`TelemetryOtlpExporter.ts`, `TelemetryExportTransport.ts`, `TelemetryEnvelopeStore.ts`, `TelemetryPolicyEngine.ts`, `telemetryExportConfig.ts`, `telemetryOtlpExport.ts`, `telemetrySchedules.ts`, `telemetryEnvelopeValidator.ts`, `failureClassification.ts`, `server.ts`, `docs/observability.md` and unit/allowlist suites; ruling E943, card 097c9b79): adds disabled-by-default environment configuration (`RELAYHALL_TELEMETRY_EXPORT_*`), a closed 73-coordinate Tier-0 OTLP/HTTP JSON mapper (`outcome.error_fingerprint`), an SSRF-hardened DNS-pinned outbound transport with redirect refusal, and a non-blocking bounded in-memory ring queue wired post-insert with `.unref()`ed background flush scheduling.
- `MM-8 + F14-ATTACH` Sealed `kf:attachment` search hit metadata and CSP-safe attachment preview UI (`KnowledgeResultValidator.ts`, `KnowledgeFanoutExecutor.ts`, `docs/contracts/knowledge-v2/selector-v2.schema.json` `v1.6`, `docs/contracts/knowledge-v2/selector-amendment-v1.6.md`, `KnowledgeAttachmentPreview.tsx`, `KnowledgeReader.tsx`, `KnowledgeReader.css`, `KnowledgePage.tsx` and sealing/preview suites; ruling E947, cards d22f5519, 82ceab15): validates and seals `kf:attachment` `hit.original` metadata (`attachmentId`, `mimeType`, `byteLength`, `sha256`, `pageNumber`, `startMs`, `endMs`) in selector schema `v1.6` while keeping `kindPriority` order (`note` -> `document` -> `report` -> `task`), and renders inline CSP-safe image, audio, video and PDF/download previews verified against `hit.original.sha256` before blob URL creation with pure-JS SHA-256 fallback.
- `ESTATE-K8S-SCALE` Track B1 multi-replica `/ws` `LISTEN`/`NOTIFY` fan-out, `/livez` & `/readiness` probes and advisory-locked sweepers (`realtimeTransport.ts`, `websocket.ts`, `routes/health.ts`, `middleware/apiRateLimit.ts`, `db/migrate.ts`, `backend/start.sh`, `TaskManagerDB.ts`, `TaskOrchestrationService.ts`, `autoArchive.ts`, `server.ts` and unit/two-backend live suites; ruling E950, card eeb383da): introduces `RealtimeTransport` (`memory` default or `postgres` `LISTEN`/`NOTIFY` via `RELAYHALL_REALTIME_TRANSPORT`) with compact `<= 1024 B` invalidation envelopes (`id`-less `principals: null` fallback above 100 recipients), unified `resolveAuthorizedRecipients` for `tasks:read` and `projects:read`, synchronous `/livez`, drain-aware and `RELAYHALL_STRICT_SCHEMA_READINESS` `/readiness` (`RELAYHALL_SHUTDOWN_DRAIN_MS`), `RELAYHALL_MIGRATE_ON_BOOT=false` startup gate, and `withPgAdvisoryLock` across periodic background sweepers.
- `PAK R1` Project-scoped Report access Solo-Compose default activation (`docker-compose.yml` and `.env.example`; ruling E537, card f2437acd): defaults `RELAYHALL_REPORTS_PROJECT_ACCESS` to `on` (`${RELAYHALL_REPORTS_PROJECT_ACCESS:-on}`) in Solo-Compose and `.env.example` with documented `off` runtime override while leaving `AuthorizationService.ts` unset-env fallback unchanged.

## [v1.0.0-beta.160] — 2026-11-18

### Connector authority via owning Account chain, driven default knowledge host command and Galaxy Graph 2.0 boundary physics & batch context menu (rulings E744, E820, E941; cards 33329326, f7572d1d, d45e0824; no migration)

- `D1-A1` Option A1 Connector object authority via the owning Account delegation chain (`AuthorizationService.ts`, `AccessVehicleService.ts`, `BlueprintResolutionService.ts`, `GrantEffectService.ts`, `GrantService.ts`, `docs/authorization.md`, `docs/grants.md`, `docs/api.md`, `.gitea/workflows/ci-full.yml`, `.github/workflows/ci-full.yml` and unit/live/mutation suites; ruling E744, card 33329326): resolves parented non-legacy Connector SQL link evaluation through `capSql` over the owning Account chain (preserving Account-side `roleGrantSql` AZ-A10 and legacy `!chain` evaluation), verifies live delegation-chain object authority in `AccessVehicleService.attachWarrant` (`R3`, refusing dead `assignerChain` links) via `AgentMintService.assertObjectAuthorityCovers`, writes creator grants for Connector/Agent-created Projects, Tasks and Reports solely to `sponsor.principalId` (aligned with `BlueprintResolutionService` prospective preview), refuses manual object grants on parented non-legacy principals with `422 CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED` (preserving parentless human/service Accounts, legacy `409 LEGACY_FROZEN` and AZ-A10 assignment grants), and marks containment bypassed for parented non-legacy principals in `GrantEffectService` (`OAuthAuthorizationService.ts` untouched, `0` SQL migrations, `0` deleted `grants` rows).
- `F14` Driven Solo-Compose host command for the built-in default knowledge connector (`setup.sh`, `scripts/test-deployment-safety.sh`, `backend/src/__tests__/knowledgeDefaultConnector.test.ts`, `docs/services.md` and `docs/knowledge-search.md`; ruling E820 `C0(b)`, card f7572d1d): extends `./setup.sh --with-default-knowledge` with `--install` (`--estate <dir>`, `--non-interactive`, `--dry-run`, `--init-arg` and binary overrides) while keeping read-only `./setup.sh --with-default-knowledge` unchanged; drives RelayBrain Solo-Compose lifecycle steps (`init`, `register`, `apply-return`, `verify`) in strict order, pauses cleanly with exit status `2` at every human or root gate (`soak-clock`, format `/2` registration and certificate fingerprint step-up with propagated `allowedNetworks` flags, `N4` lifecycle exporter confirmation, manual channel bearer placement and Core restart without reading `secrets/channel.secret`, authenticated `rh.knowledge-source.return/1` `lifecycleKey: {kid, jwk}` validation, and `soak-lifecycle` from authoritative `install-state.json`), and guards existing bundles against `N5` key regeneration.
- `KV-G10` Galaxy Graph 2.0 expanded-bubble boundary physics, `orphanRing` removal and right-click batch expansion context menu (`KnowledgeVaultGraphTab.tsx`, `KnowledgeVaultGraphTab.css`, `knowledgeGraph.ts`, `knowledgeGraphLayout.ts`, `KnowledgeVaultGraphTab.test.tsx` and `knowledgeGraphModel.test.ts`; ruling E941, card d45e0824): keeps hub `collideRadius` at the core disc (`Math.max(24, hub.radius + 16)`) so own children pack inside their bubble, enforces membership-aware `expandedBubbleExclusion` and `enforceExpandedBubbleBoundaries()` projection separating unrelated hubs/non-members and sibling expanded bubbles without overlap, removes the decorative SVG `orphanRing` guide while retaining scalar `unlinked` counts and framing actual hubs on `Fit View`, raises `GRAPH_GALAXY_MAX_NODES` and `GRAPH_LOAD_ALL_MAX_BATCH` to `1,000` (keeping `GRAPH_CLUSTER_BATCH_SIZE = 50` per HTTP page), and adds viewport-clamped right-click context menus with `Expand +50`, `Expand +100`, `Expand +200` and `Load all`.

## [v1.0.0-beta.159] — 2026-11-18

### Security & identity: per-principal `/ws` task stream isolation, group-only OIDC admission hardening and 1 MiB JSON body-ceiling regression suites (ruling E940; cards 016bf025, c005f090, 0a42b17d; no migration)

- `WS-ACTOR-ISOLATION` Per-principal `/ws` task stream authorization and cross-project dependency filtering (`websocket.ts`, `server.ts`, `TaskManagerDB.ts` and `websocketTaskIsolation.test.ts`; card 016bf025): replaces blind `wsService.broadcast(...)` listeners with `wireTaskWebSocketEvents`, enforcing the `GET /tasks` (`tasks:read`) route ceiling and per-principal `authorizationRepository.authorizedIds` read checks across `tasks.updated`, `task.created`, `task.updated` (including `dependentTasks` and `dependsOn` cascades), `task.archived` and `task.deleted` (capturing pre-delete authorized readers inside `TaskManagerDB.deleteTaskWithin`), stripping unreadable cross-project dependency lists while keeping `blocked` accurate, re-verifying live session tokens and JWT expiry on open sockets (`1008` eviction), and refusing `task.*` / `tasks.*` on blind `broadcast()`.
- `SSO-GROUP-ADMISSION` Group-only OIDC admission hardening, operator runbook and `1 MiB` JSON body-ceiling regression suites (`IdentityProviderService.ts`, `ssoGroupClaims.ts`, `ssoGroupOnlyAdmission.test.ts`, `knowledgeSourceRegistration.test.ts`, `knowledgeSourceRegistrationLive.test.ts`, `telemetryOtlpEndpoint.test.ts`, `docs/sso-group-admission.md`, `docs/README.md`, `docs/api.md` and `docs/observability.md`; cards c005f090, 0a42b17d): bounds OIDC `groups` claim entry octets (`MAX_GROUP_CLAIM_VALUE_OCTETS = 1024`), records `group_binding_mode`, `groups_claim`, `login_group_whitelist_enabled` and `required_claims_keys` (`_before` / `_after` without claim values) across `IdentityProviderService` `create` / `update` and transactional `createWithin` / `updateWithin` audit payloads, documents group-only OIDC relying-party admission and offboarding, and covers the `300 KiB` registration bundle cap alongside the `1 MiB` global JSON body ceiling.

## [v1.0.0-beta.158] — 2026-11-17

### Automatic project compartment access, full-workspace Galaxy Graph, 7-state Map & Overview palette and searchable entity selectors (rulings E938, E939; card d509cb0d; no migration)

- `CORE-ACCESS-P6` Automatic project compartment access for administrators and owners (`KnowledgeLifecycleExporter.ts`, `KnowledgeSourceAccess.ts` and `knowledgeAutoProjectAccess.test.ts`): exports active and archived projects as readable lifecycle compartments (`active: true`) and grants implicit read/write project access to active parentless human administrators (`ROLE_ACT_ISSUER_ROLES`), human project owners and active group stewards on active projects while restricting archived projects to read-only grants (`write` excluded with `project-inactive`) and emitting `0` implicit grants to delegated, disabled, non-human or ungranted accounts.
- `KV-G9-WORKSPACE` Full-workspace Galaxy Graph layout, `50`-page cursor MOC lookup and 3-tier LRU eviction (`KnowledgeVaultGraphTab.tsx`, `KnowledgeVaultGraphTab.css`, `KnowledgePage.tsx`, `KnowledgePage.css` and `knowledgeGraph.ts`): widens the Knowledge page layout on the Graph tab with viewport-bounded stage sizing, expands Topic maps hubs directly across up to `50` cursor-resumed note pages, and preserves pinned/active hubs during 3-tier LRU canvas node eviction.
- `MAP-PALETTE-P6` & `UI-TASK-DETAIL-RAIL` Coherent 7-state task palette, archived Map progress, tier statistics cards and Task Detail rail layout (`variables.css`, `MapView.css`, `MapAggregateCard.tsx`, `MapViewportCard.tsx`, `mapGraphModel.ts`, `mapLegend.ts`, `mapLegendCascade.ts`, `StatsCard.css`, `TaskCard.css`, `TaskColumn.css`, `SubtaskList.css`, `TaskDetailPage.css`, `DashboardPage.tsx` and `docs/design-system.md`; rulings E938, E939): aligns semantic task state tokens across Map, board cards, subtask bars and tier statistics cards across `relay-dark`, `relay-light` and `high-contrast`, preserves archived project/phase progress counts on the Map, and keeps Task Detail rail action buttons from wrapping character-by-character next to long dependency labels.
- `UI-SEARCHABLE-SELECTS` Control-kit `SearchableSelect` combobox disclosure and portal entity-list adoptions (`SearchableSelect.tsx`, `SearchableSelect.css`, `ProjectOwnerPanel.tsx`, `TimelinePanel.tsx` and `AccessManagerPage.tsx`; ruling E939, card d509cb0d): adds a keyboard-accessible portal listbox disclosure with live search across option labels, group headings and keywords while leaving native `Select.tsx` unchanged, adopts it across Project Owner, Timeline (`Project`, `Current phase`, `Person`, plus external search-chip reset guard) and Access Manager entity pickers, and hardens test scroll/chunk timing (`KnowledgePage.tabs.test.tsx`, `KnowledgeReadPage.backlinks.test.tsx`).

## [v1.0.0-beta.157] — 2026-11-17

### Knowledge views: Galaxy Graph 2.0 real-browser pointer-capture threshold and SVG focus outline fix (cards 47d15b74, 13c2a8d9; no migration)

- `KV-G8` Galaxy Graph 2.0 pointer-capture drag threshold and SVG focus box fix (`KnowledgeVaultGraphTab.tsx`, `KnowledgeVaultGraphTab.css` and `KnowledgeVaultGraphTab.test.tsx`): defers `svg.setPointerCapture(pointerId)`, `physics.dragStart(...)` and stage-pan capture from `pointerdown` until `>= 4px` pointer movement (`handleStagePointerMove`) so W3C Pointer Events do not retarget stationary or sub-threshold native `click` (1-click Quick-Peek) and `dblclick` (`+50` containment bubble expansion) onto `<svg>`, binds `onPointerCancel` alongside `onPointerUp` for clean release/reset, and suppresses browser rectangular `:focus` outlines on `.knowledge-vault-graph-cluster`, `.kv-galaxy-note-node` and `.kv-galaxy-ref-node` while preserving `:focus-visible` keyboard focus rings.

## [v1.0.0-beta.156] — 2026-11-16

### Knowledge views: Galaxy Graph 2.0 elastic physics, navigation & containment bubbles and governed Quick-Peek Topic Map fallback (cards bd9b400d, 47d15b74, 13c2a8d9; no migration)

- `KV-MOC-UX` Governed Quick-Peek Topic Map (MOC) fallback, navigation stack and title unescaping (`KnowledgeReader.tsx`, `KnowledgeReader.css`, `knowledgeModel.ts`, `KnowledgeReadPage.tsx`, `KnowledgeBrowse.tsx` and `KnowledgeNotes.tsx`): probes `GET /api/knowledge-contents/links` when raw `GET /knowledge-contents` is refused on a source declaring outgoing links, renders readable Map of Content entries with category/compartment badges, `More outgoing links` pagination and an internal `← Back to map` Quick-Peek navigation stack (preserving the exact refusal alert and audit reference on non-MOC refusals), and decodes `\uXXXX` printable BMP escapes (`\u2014` -> `—`) across displayed titles.
- `KV-G8-ENGINE` Galaxy Graph 2.0 physics engine, cursor wheel zoom, fullscreen mode and AABB label collision culling (`KnowledgeVaultGraphTab.tsx`, `KnowledgeVaultGraphTab.css`, `knowledgeGraph.ts`, `knowledgeGraphLayout.ts` and `KnowledgeGraphPage.tsx`): removes the `1.55x` zoom auto-expand burst in favour of a 2-slot epoch-isolated list-fetch semaphore with `AbortController` cancellation, adds native `{ passive: false }` cursor-centred wheel zoom (`25%..350%`), runs a live `d3-force` elastic simulation (`alpha < 0.005` auto-pause, hub-drag child & wikilink entrainment), adds `Full screen` (`f` / `Escape`) mode with isolated stage stacking (`isolation: isolate`), and culls overlapping labels in screen space with an opaque Pop-Forward hover/tap card (`.kv-galaxy-pop-card`).
- `KV-G8-NAV` Galaxy Graph 2.0 1-click Quick-Peek, `+50` containment bubble expansion and right-click Focus View (`KnowledgeVaultGraphTab.tsx`, `knowledgeGraph.ts` and `knowledgeGraphLayout.ts`): opens `<KnowledgeReader>` Quick-Peek on single-click of note/document/MOC nodes (suppressing Pop-Forward cards and context menus while Quick-Peek is open), expands hubs in `+50` batches (`type=moc` first, up to `350` canvas nodes) inside a monotonically growing `.kv-galaxy-containment-bubble` with live remaining counters, and enters right-click Focus View (`All Galaxy -> Hub -> Subnode [Exit focus]`).

## [v1.0.0-beta.155] — 2026-11-16

### Knowledge views: Second Brain Overview dashboard, interactive Galaxy Graph explorer and Quick-Peek sticky header fix (cards 6adf965d, 6ba73235, 459229d9; no migration)

- `KV-S8` Second Brain content & digestion overview (`GET /api/knowledge-source-content-statistics/:id`, MCP `relayhall_knowledge_content_statistics_get`, CLI `relayhall knowledge-content-statistics <source_id>` and Dashboard `/dashboard/knowledge?tab=overview`): derives audience (`estate` vs `own`) server-side under `services:read`, reads `POST /knowledge/stats` via outbound endpoint trust (`KnowledgeContentStatistics.ts`, fail-closed on `/` or `.md`), updates `MODEL_FACING_TEXT_DIGEST` to `sha256-c8f1f781745c6b179cae40675ef85007cbab4b50ea41a523f9fb03416cb47c83` (`121` tools) and renders live vault health pills, note/tier breakdowns, vector ledger/live collection counts, retrieval evaluation metrics, notes-over-time trend and digestion counters (strictly scoped to own readable counts for non-administrator callers).
- `KV-G7b` Interactive Second-Brain galaxy graph (`KnowledgeVaultGraphTab.tsx`, `KnowledgeGraphPage.tsx`, `knowledgeGraph.ts`, `knowledgeGraphLayout.ts`, `KnowledgeNotesListExecutor.ts`, `KnowledgeBoardAdapter.ts` and `KnowledgeNeighbourhoodExecutor.ts`): extends grouped `POST /api/knowledge-contents/notes/list` validation with bounded `noteCount`, `documentCount`, `mocCount`, `orphanCount` and up to `240` `clusterEdges`, enriches linked `task` references with `title`, `status` and subtask counts, and renders a zoomable/pannable galaxy canvas (`25%..350%`, proportional save/MOC node sizing, `Canvas | List view` toggle and live multi-hop neighbourhood links).
- `KV-UX3` Quick-Peek sticky header fix (`KnowledgeReader.css`): removes top scroll bleed above the sticky `.knowledge-reader-head` (`padding-top: 0` on `.knowledge-reader`, full-bleed header margin/border and `z-index: 3`) across desktop and mobile viewports.

## [v1.0.0-beta.154] — 2026-11-16

### Knowledge writes & Group spaces: 4-tier Group & Public knowledge saves, `v2` lifecycle `group_spaces`, live write-door tier checks and Group writer management (cards 83d4b807, db650d03; migration 196)

- `KnowledgeLifecycleExporter` emits `schema_version: 2` with `group_spaces` (active Group principals, active members, live stewards, delegated `group_knowledge_writers` and active human grants bounded by the `10,000` combined entity cap) and unions direct `knowledge_shared_writers` rows with active human members of active Groups listed in `knowledge_public_group_writers`.
- Migration `196_knowledge_group_and_public_writes.sql` adds `group_knowledge_writers`, `knowledge_public_group_writers` and `knowledge_write_proposal_targets`; `KnowledgeArmEvaluator` and `KnowledgeWriteExecutor` enforce instant (`0 s`) pre-dial and post-dial live SQL write tiers across `group`, `project`, `public` and `base` targets (including opaque `{compartmentId}` targets, `revisionOf` with omitted target and `403 task_context_shared_target_forbidden`), strictly requiring listed human Account or active Group writer standing for `public` writes.
- Signed-in step-up routes (`GET`/`POST`/`DELETE /api/groups/:id/knowledge-writers` via live steward standing and `/api/knowledge-shared-writers` `groupWriters`), MCP (`relayhall_knowledge_note_propose` `public` and `{groupId}` target arms and `relayhall_knowledge_shared_writers_list` `groupWriters` output, keeping `MODEL_FACING_TEXT_DIGEST` unchanged), CLI (`relayhall knowledge shared-writers` Group flags and `knowledge propose`/`upload`), OpenAPI and Dashboard (`Team` Group Knowledge Space & Writers card and `Knowledge -> Access` Group public-area writers).

## [v1.0.0-beta.153] — 2026-11-16

### Knowledge reader & search ergonomics: collapsed properties, sticky sidebars and back-navigation session cache (knowledge views KV-UX1 and KV-UX2; cards 75674dff, 11bd00b4; no migration)

- Quick-Peek and Full Reader collapse note metadata properties by default (`defaultOpen=false`), remove the duplicate Quick-Peek Expand toggle and nested Full Reader side drawer, make `.knowledge-reader-head` and Full Reader left TOC / right links sidebars sticky on desktop with bounded scroll and mobile hamburger clearance (`padding-left: 60px` at `<=1279px` and top clearance at `<=767px`), and switch `.app-layout`, `.main-content` and `.page-content` horizontal overflow to `clip`.
- Search tab query and filters (`q`, `sources`, `kinds`, `categories`, `archive`, `superseded`) sync into URL search parameters and return paths (`location.state.fromSearch`); a bounded per-principal `sessionStorage` back-cache (`15`-minute TTL, up to `10` LRU entries, `256 KiB` UTF-8 cap, up to `100` opened handles, cleared on logout or `401` expiry) restores Search and Browse results, post-commit scroll position (`scrollY`), `Opened` badges and a `Restored` banner with `Refresh` when returning from Full Reader or Graph.

### Knowledge notes: grouped overview relay, four-plane `group` filter and 3-level Graph tab explorer (knowledge views KV-G6b+TAB; owner rulings E899, E904, E906, E918, E930; card 24aee854; no migration)

- `POST /api/knowledge-contents/notes/list` accepts `view: "overview"`, optional `group` (`"shared"` or a `GROUP_SLUG_RE` compartment slug) and `limit` up to `200`, validates and relays source `groups[]` (`group`, `label`, `noteCount`, `mapCount`, `hub`), and surfaces `--group` / `group` across CLI (`relayhall knowledge notes`), MCP (`relayhall_knowledge_note_list`), REST and OpenAPI.
- The Knowledge page adds a fourth `Graph` tab (`/dashboard/knowledge?tab=graph`) alongside the standalone `/dashboard/knowledge/graph` Neighbourhood Explorer (`KV G5`), providing a 3-level progressive drilldown (Vault Overview compartments -> Compartment maps & hub -> Note local neighbourhood graph) with graceful inline fallback on pre-`G6a` sources.

### Reports & Project access: dormant Project-scoped Report access rules and four-plane dry-run preview (PAK-R1; owner ruling E537; card f2437acd; no migration; shipped off by default)

- Behind the runtime switch `RELAYHALL_REPORTS_PROJECT_ACCESS` (and alias `RELAYHALL_REPORTS_FOLLOW_PROJECTS`, default `false` when unset), Project-attached Reports (`cardinality(task_ids) > 0` with tasks in a Project) require Project read authority alongside `reports:read` across list, point-read, Task reference and Access Explorer surfaces while preserving standalone Report behavior (`cardinality(task_ids) = 0`) and Connector `own(project)` caps.
- Administrator four-plane dry-run preview across REST (`GET /api/reports/access-dry-run` and `/api/reports/access-preview`), OpenAPI, MCP (`relayhall_reports_access_dry_run`), CLI (`relayhall reports access-dry-run` and `--json`) and Dashboard (`Settings -> Access -> Preview Reports follow Projects`) compares current vs Project-scoped Report visibility (`summary`, `reportsReaderImpact`, `perProjectImpact`, `accountImpact`, `connectorImpact`, `wildcardAndProfileHolders`, `perReportImpact`, `attachedProjectReports`) without mutating grants or turning the switch on.

## [v1.0.0-beta.152] — 2026-11-15

### Knowledge search ratings: honest meaning and word match shares and deterministic query reading in label mode (search ratings SR-S1 and SR-S2; owner rulings E908, E929, E537; card 44f6f690; selector amendment v1.5; no migration)

- Selector contract v1.5 (`docs/contracts/knowledge-v2/selector-v2.schema.json`, `selector-amendment-v1.5.md`, `fixtures-ratings-v1.5.json`) adds optional per-hit `match` (`words` `0..1` share of distinct `kf-bm25-v1` query terms, optional `meaning` `0..1` semantic cosine, optional `strength` `"strong" | "weak"`, optional finite `wordScoreRaw` including negative BM25 IDF values, and optional `rules`) and optional per-group `reading` (`kinds`, `rules`, optional `hint`, and optional `reranker`) for deterministic query reading (`label` mode) and prefix narrowing; malformed optional subfields drop individually without dropping the hit or setting `invalidResults`, protocol v1 responses strip both fields, `reading` counts toward per-source and `900 KiB` response byte caps, and provenance rendering keeps source text JSON-quoted and inert inside `BEGIN_UNTRUSTED_...` fences.
- Four-plane parity (`E537`) across REST/OpenAPI, MCP (`relayhall_knowledge_source_search`), CLI (`relayhall knowledge search` and `--explain`), and the Dashboard knowledge console and notes views: result cards replace raw RRF `Score: 0.02` with `Rank n`, render `Meaning 0.xx · Words x of y` (`Meaning not measured` when semantic cosine is omitted, `not measured` when `match` is omitted, `raw BM25` in detail and `--explain` when `wordScoreRaw` is present), surface per-group `Read as: ...`, `rules`, `re-ranker not applied`, `hint`, and per-hit `match.rules`, and display `No strong match` on non-empty weak-only groups while preserving `No matching authorized results.` / `no matching authorized results` on empty groups.

## [v1.0.0-beta.151] — 2026-11-15

### Knowledge lifecycle exporter: state-digest pinning, offline helper and status record (lifecycle pin race S1; owner ruling E901; card 4ab89a3c; no migration)

- The knowledge lifecycle exporter pins a source to one or two accepted `sha256:<64 hex>` canonical Service state digests (`acceptedServiceStates`, mutually exclusive with legacy `expectedServiceRevision` for the transition release), cross-checks the published descriptor `content_hash` and the eight owner-plane knowledge columns before issuing a generation, records non-secret `LifecyclePinStatus` (`currentServiceState`, `acceptedServiceStates`, `acceptedStateCount`, `lastGoodRenewalAt`, `lastRefusalReason`, `lastRefusalAt`) in process memory, and provides `scripts/lifecycle-state-digest.py` (used by `setup.sh --with-knowledge-exporter`) with 39 cross-language test vectors.

### Services & knowledge sources: lifecycle state-digest write refusal guard, deliberate-stop override, dry-run preview and four-plane pin status (lifecycle pin race S2; owner ruling E901; card 4c2c4868; no migration)

- When `RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG` is set, descriptor publish (`PUT /services/:id/descriptor`), owner-plane Service updates (`PATCH /services/:id`), knowledge-source registration and change-request approvals fail closed with `503 LIFECYCLE_STATE_UNKNOWN` when exporter config is invalid or the validation snapshot is missing or older than 30 seconds, and refuse with `409 LIFECYCLE_STATE_NOT_ACCEPTED` (naming the would-be `lifecycleStateDigest` and recording the refusal on the pin status) when the source is in `acceptedServiceStates` mode and the resulting digest is not accepted (`expectedServiceRevision` sources remain unblocked during transition).
- Signed-in human dashboard sessions with a fresh single-use `knowledge.source.lifecycle_deliberate_stop` step-up token can explicitly override `409 LIFECYCLE_STATE_NOT_ACCEPTED` for a deliberate stop (refused with `403 BEARER_ACT_REQUIRES_SESSION` on bearer, Connector, Agent, API key and `cli_session` credentials, and absent from MCP tools); `?dryRun=true` returns the resulting `lifecycleStateDigest` and acceptance preview inside a rolled-back transaction, and `lifecyclePin` status is surfaced across REST, OpenAPI, MCP (`relayhall_knowledge_source_status_get`), CLI and Dashboard.

### Knowledge sources & Action Center: per-lapse `staleSinceAt` and zero-migration owner action item (lifecycle pin race S3; owner ruling E901; card ce5cc236; no migration)

- When a configured knowledge source's lifecycle renewal lapses past 45 seconds (`LIFECYCLE_STALE_SNAPSHOT_THRESHOLD_MS = 45_000`), the exporter latches `staleSinceAt` once for that lapse (frozen across repeated failed ticks and cleared on the next good renewal), surfaces `staleSinceAt` across REST, OpenAPI, MCP, CLI and Dashboard, and emits at most one open `decision:lifecycle-stale-<sourceId>` owner action item (visible only to root/administrator login sessions, markable seen per lapse, and resolved automatically on renewal).

### Knowledge notes: seeded local graph explorer (knowledge views KV G5; owner rulings E899, E904, E906, E918; card 5fb5eb64; no migration; shipped dark)

- Adds `/knowledge/graph?s=<source>&h=<handle>` and "Open in graph" entry points on the note reader, search rows and browse rows when a source's descriptor declares both `neighbourhood: true` and `edges: true`: keys nodes in memory by `noteId` (`N8` handle healing on re-read, one newest handle per `noteId` in `POST /knowledge-contents/edges`, clean seed reload on mixed-`dv` `invalid_handles`), supports Focus, paged Expand (`24` per page), Collapse, seed-only Depth 2, Re-centre, and on-demand pairwise link checks (`12`-node groups, concurrency `4`, one run per shown node set with cool-down) within caps (`150` nodes, `400` edges, `2` hops), and runs a bounded `<= 300`-tick `d3-force@3.0.0` Web Worker layout with automatic fallback to the keyboard-accessible list view and hostile-text-safe SVG `<text>` rendering.

## [v1.0.0-beta.150] — 2026-11-15

### Knowledge notes: note properties from the leading metadata block and back navigation to the source view (knowledge views KV-8; card 4efb6f86; no migration)

- The full-page reader and side panel split a note's leading `---` metadata block off before rendering (strict scalar, list, boolean, number and ISO-date subset, bounded to 200 lines / 16 KiB, unparsed fallback for other dash-closed blocks) and render parsed properties under "About this note" without turning the block into a heading, table-of-contents entry or page title; Raw view stays exact.
- Knowledge page views (`?tab=sources|notes`, `view=explore`, Browse `source`/`show`/`area`/`order`) are addressable and carried as `knReadOrigin` across Browse links, "Open full page", wikilink hops, trail steps and in-note anchors so the reader's back arrow returns to the originating view.

### Services: knowledge-source descriptor publish and metadata update require a signed-in session (lifecycle pin race S0; card 4851f4fb; no migration)

- `PUT /services/:id/descriptor` and `PATCH /services/:id` on a Service that is a knowledge source refuse bearer credentials with `403 BEARER_ACT_REQUIRES_SESSION` and record `service.descriptor_publish` and `service.update` audit rows in the act's transaction; signed-in sessions, initial registration and non-knowledge Services are unchanged.

### Knowledge notes: auto-load backlinks pages at the end of the list (knowledge views KV-9; card 3b0f677c; no migration; shipped dark)

- The reader's backlinks panel automatically loads up to 8 pages (`AUTO_PAGE_READ_CEILING`) per opened note as the end of the list enters view (each cursor once, one read in flight, stopping on failure or a looping cursor), while keeping "More backlinks" for manual paging and retry.

### Telemetry: `otlp.codex` translation for recorded Codex exec shapes (telemetry S-C1; card 75de0b6b; no migration)

- Adds the `otlp.codex` product profile (`codex_exec` aliased to `codex`) for recorded Codex runs: session start with provider, model and stated reasoning effort, user turns, and counted `response.completed` model calls with exact token figures, while refusing the recorded prewarm shape under `OTLP_CODEX_PREWARM`.

### Knowledge notes: principal-scoped stable note ids and sealed cursor page counter (stable note id N1; owner ruling E918; card 2ee4003b; no migration)

- Every content handle returned to an authenticated principal carries a 27-character `nid1_` HMAC-SHA256 `noteId` (`parentNoteId`, `originalNoteId`, `superseded.byNoteId`, `derivedNoteId` where present) derived from the active handle key, principal id, source id and ref; `noteId` is never issued without a principal and never accepted as an input.
- Sealed page cursors (`neighbourhood`, `links`, `list`, `backlinks`) carry page counter `p`, refuse cursors at `KNOWLEDGE_CURSOR_PAGE_CAP` (1000) as `cursor_limit` before dialling the source, and refuse a source that returns the same cursor as `source_protocol_error`; dashboard "no note twice" deduplication keys on `noteId` first.

### Telemetry: derived `allTokens` keyed on translation and provider (telemetry S-D3; owner ruling E919; card d0526009; no migration)

- Read-time `allTokens` across sessions, session detail and stats counts `input + output` for `otlp.openinference` and `otlp.genai` rows regardless of provider (`allTokensUnknownConvention = 0`), `input + cache_read + cache_write + output` for other `anthropic` rows, `input + output` for `openai` rows, and `input + output` (repeated in `allTokensUnknownConvention`) for any other row across REST, OpenAPI, MCP, CLI and Stats.

## [v1.0.0-beta.149] — 2026-11-14

### Telemetry: real harness recordings as test fixtures (telemetry second wave S-B0; card fd45804f; no migration)

- Sanitized recordings of four Claude Code print runs and two Codex exec runs (one thread, two turns) back backend and CLI tests: event and field names, the Codex service name, reasoning effort, prompt redaction, the prewarm response, and that Codex turn usage is cumulative per thread.

### Connector ring: Codex usage is the last running total, never a sum (telemetry S-A fix; card 1c9bf639; no migration)

- Codex prints the thread's running total on each `turn.completed`, so the ring now posts the last one whole instead of summing turns. A count the last turn did not print, or printed malformed, is null; counts are read as integers or ASCII-digit strings. Claude Code usage is unchanged.
- The ring mutation drill's Codex sum control is re-anchored on the new code (it restores the per-turn sum) and names the renamed Codex usage test.

### Telemetry: reasoning effort under envelope 1.1 (telemetry S-D1; card 1147c1dc; no migration)

- `model.reasoning_effort` (none, minimal, low, medium, high, xhigh, max) is accepted under any 1.x label; any other value is refused as `INVALID_ENVELOPE`. `GET /telemetry/discovery` says `acceptedMinor` 1.
- The connector ring reads `acceptedMinor` once per start and sends the effort Codex states only to a board that advertises it; any other board gets the 1.0 envelope without it. The ring mutation drill gains three effort controls.

### Telemetry reads on every plane, with effort and All tokens (telemetry S-D2; owner ruling E888; card 0edd72e4; no migration)

- Sessions, session events and Stats carry stated efforts, `effortMix` and `allTokens` (by provider; other providers counted as unknown convention), derived from stored rows.
- MCP `relayhall_telemetry_presence_list`, `_sessions_list`, `_session_get` and `_stats_get` (introspection, `services:read`), OpenAPI entries, and CLI `relayhall telemetry presence | sessions | session | stats`, each one GET of the REST read route.
- The dashboard shows an Effort column on Sessions and the session timeline, and an All tokens tile and a Reasoning effort table on Stats.

### Knowledge notes: backlinks and edges relays (backlinks and graph G3; card 800cf823; no migration; shipped dark)

- Descriptor notes flags `backlinks` and `edges`. `GET /knowledge-contents/backlinks` relays a note's backlinks (at most 24, no total, a sealed cursor); `POST /knowledge-contents/edges` answers the edges among 1 to 25 held handles of one source.
- MCP `relayhall_knowledge_note_links` view `backlinks` and the read-only `relayhall_knowledge_note_edges`; CLI `relayhall knowledge backlinks` and `relayhall knowledge edges`.

### Knowledge notes: backlinks panel in the reader (backlinks and graph G4; card b84ef9bd; no migration; shipped dark)

- The full-page reader shows a Backlinks panel only for a source that declares `notes.backlinks`: 24 a page, no count, each title opening that note, further pages on a "More backlinks" click only.

## [v1.0.0-beta.148] — 2026-11-14

### Knowledge notes: browse a note's outgoing links (knowledge views slice S2; card dc72ced5; no migration)

- `GET /knowledge-contents/links` relays a note's outgoing links from a source that declares `notes.links`: in body order, at most 24 per page, each a sealed handle with its title; an opaque cursor continues the same view. A source whose link index is not updated yet answers `not_available_yet`, shown as "Available after the link index update", never as an error or an empty list. MCP `relayhall_knowledge_note_links` gains the `outgoing` view; CLI `knowledge links`.
- The full-page reader turns a note's wikilinks into reader links from the released pages, shows the rest as grey text, reads further pages on demand with a bounded automatic walk, and walks hops through history.

### Agent writes: whether an agent wrote to a Task, and when (task-activity contract v2, owner ruling E864; card 62fc7bef; migration 194)

- Migration 194 adds `mcp_action_log.board_write` (nullable; older rows never count) and a partial index for ok Task writes. A change tool's call counts as a write only when it made a 2xx non-GET board request that was not a dry run and whose answer did not say that nothing changed.
- `GET /tasks/agent-writes?ids=` reads the newest agent write per readable Task (active, stale or none) beside the unchanged v1 activity route; MCP `relayhall_task_agent_writes_list` (introspection, `tasks:read`) reads the same route.

### Agent writes on the dashboard (card 3f14b57a; no migration)

- The In Progress Kanban card, the Map tile, "Currently working on" and Task details show "Agent wrote 3 min ago", "No agent write for 2 h" or "No agent write recorded" from one shared refresh, green under nine minutes and grey after. The card's agent-write line replaces the heartbeat badge.

### CLI: `task-agent-writes`, and board text is inert in every human error (card 4d822b40; no migration)

- `relayhall task-agent-writes <id>...` reads `GET /tasks/agent-writes` and prints state, age, exact time and who; `--json` prints the board's body unchanged.
- Every human-mode error and refusal printer strips control characters from server text through one shared helper, and keeps a server message on one line. `--json` output, exit codes and the CLI's own wording are unchanged.

### Connector ring: a run's usage on the board (telemetry design S-A; card 1c9bf639; no migration)

- A ring run posts a session envelope as the harness starts and a usage envelope when it ends (model, token counts, Claude Code's estimated cost; null for a value the harness did not print), under the run's Agent, before its Report and its revoke. A failed post is named in the run Report and never fails the run.
- No board-client failure skips a run's revoke; Retry-After is read as ASCII digits only and capped.

### Knowledge notes: Browse a source's notes (knowledge views slice S4; card 864da0f4; owner ruling E869; no migration)

- `GET /knowledge-notes` relays a source's note list (a source that declares `notes.list`): one page of at most 24 notes the caller may read, by title or path, each a sealed handle with its title, kind, category, compartment and snippet, narrowed by compartment, category or type; an opaque cursor continues the list. A note the caller cannot read is never listed or counted; an archive category is refused like an unknown one (E869). MCP `relayhall_knowledge_note_list`; CLI `relayhall knowledge notes`.
- The dashboard Notes tab gains Browse: maps of content first, then topic hubs or every note, each title opening the full-page reader. `GET /knowledge-sources` carries each source's `archiveCategories`, which Browse never offers.

### Report delete through a change request runs the direct delete's evidence check (owner rulings E767 A1 and E865; card 5752ccb0; no migration)

- Approving a `report.delete` change runs the direct delete's lock order and evidence check inside the decide: a requester that is an implementation seat of any live-linked Task, or a decider the direct delete would refuse, is answered 409 `REPORT_IS_TASK_EVIDENCE`; lock contention is the retryable 409 `TASK_REVIEW_EVIDENCE_BUSY`. The request stays pending and the step-up is not consumed.
- Task terminal writers (delete, a completing verdict, a move into completed or archived, finish without verification, owner completion) lock the Task's related requests before the feed lock, so a decide and a terminal act on the same Task no longer deadlock.

### CI: the Knowledge search console drill has its own full-tier job (machinery queue 9b761f09)

- The drill moves unchanged into `knowledge_console_controls` (120 minutes, its own database); the full tier now has thirteen jobs.

## [v1.0.0-beta.146] — 2026-11-13

### Task detail Relations: editable, linked Dependencies (owner ruling E766; card a5ff4546; no migration)

- Task detail › Relations lists each Dependency and each Dependent as a link to its Task. A caller the server allows gets an Add Dependency picker (a board search narrowed to Tasks the caller can read) and a Remove control per edge; both send the same `POST /tasks/{id}/dependencies` and `DELETE /tasks/{id}/dependencies/{depTaskId}` the CLI and the MCP tools send, so the door decides. Its refusals (cycle, self, duplicate, not found, forbidden, hold) are shown in plain words.
- `GET /tasks/{id}` carries `dependencyAccess.{add,remove}` (`allowed`, `reason`): a caller-scoped display hint asked of the same authorization stages the two routes pass. It is never a gate. It does not consult the Connector hold, so a Task read stays free of hold reads; a held Connector may be shown a control, and the act is answered 423 `USAGE_HOLD`.
- The account-control arm of the shared authorization stage is one function used by the stage and the hint; its behaviour is unchanged.
- `scripts/non-uuid-path-id-mutations.py`: the account-owner shape control names the full-UUID test in that function again.

### Task detail Reports: link and unlink a Report through one door (owner ruling E767; card f3322b25; migrations 191 and 192)

- A Task's Report link is now a soft, reversible fact: a live `task_references` row of kind `report`, kept equal to the Report's `task_ids` (native verdict Reports keep `task_ids` only). New routes `POST /tasks/{id}/report-links`, `POST /tasks/{id}/report-links/{reportId}/unlink` (a `reason` is required) and `GET /tasks/{id}/report-links[?include=unlinked]`.
- Linking needs Report read plus Task write, Shepherd or Verifier standing. An implementation seat never unlinks; a link that is evidence of record needs the Verifier or the account owner; a completed Task admits only the account owner. A verifier Agent may link and unlink on its own bound Task only; every other act stays capped. Each act writes a stream entry, a `task.report_linked` / `task.report_unlinked` feed event and an audit record.
- The older writers go through the door: `PATCH /reports` adds links and refuses removals, `POST /reports` with `task_ids` needs door standing on each Task, and deleting a live-linked Report needs unlink standing on every Task.
- Both writes are keyed on the shared retry middleware (`task.report.link`, `task.report.unlink`; credential-scoped, replay `return`). Migration 191 adds the unlink columns and backfills both directions; migration 192 restates the two retry-contract CHECKs. `database/release-review-drain-preflight.sh` is the read-only release drain check.
- Dashboard: Task detail "Reports & handovers" gains Link a Report, a per-row Unlink that asks for a reason, and an Unlinked group. MCP `relayhall_task_report_link`, `relayhall_task_report_unlink` and `relayhall_task_report_links_list`; CLI `relayhall task-report-link`, and `report update --add-task/--remove-task` use the door.
- Lock order: a Report delete (hard and soft) and the Report-side door (`POST /reports` and `PATCH /reports` naming Tasks) lock the linked Tasks first, in ascending id order, then the Report, as link and unlink do, so they serialise with review entry, completion and review attempts and never deadlock. Lock contention (a deadlock, a lock timeout or a serialization failure), or links that keep changing during a delete, answers the retryable 409 `TASK_REVIEW_EVIDENCE_BUSY`, never a refusal of standing.

### Knowledge search ratings on every plane (knowledge views slice S9; card 9d12548f; selector amendment v1.4; no migration)

- A knowledge search result may carry, additively, `explain` (the retrievers that matched, its rank per leg, the source's own score and the best possible score in that mode), `authorityClass`, and `superseded` (a newer version exists; `by` is its sealed handle, sent only when the caller may read it). `score` is unchanged.
- `includeSuperseded: true` asks a source for the older versions it hides by default. Each new field is validated on its own: a malformed or over-size value drops the field, never the result.
- REST/OpenAPI, MCP (`relayhall_knowledge_source_search`), CLI `knowledge search --explain` and `--include-superseded`, and the dashboard console (rank, a score bar, Words/Meaning, Canonical/Wrap-up, Superseded, Show older versions).

### Reorder a Project's Phases in one act (owner ruling E832; card c3853d59; migration 193)

- `POST /projects/{id}/phases/reorder {order}` puts every non-archived Phase of the Project in a new order in one transaction. The set must match exactly (409 `PHASE_ORDER_MISMATCH`, nothing moves); authority is the Phase edit's on every Phase (403 `PHASE_REORDER_FORBIDDEN`); an unreadable Project is concealed, an archived one refused. Moved Phases rotate their revision; one `project.updated` event and one audit row per act.
- Optional `Idempotency-Key` as the credential-scoped `phase.reorder` operation; migration 193 restates the two retry-contract CHECKs with it.
- MCP `relayhall_phase_reorder`, CLI `relayhall phase reorder PROJECT PHASE_ID...`, and the dashboard: drag handles and Move up / Move down, shown only when `GET /projects/{id}/phases` says `viewer.canReorder`; keyboard focus follows the moved Phase.

### Knowledge notes read as Markdown, on a full page of their own (knowledge views slices S1 and S3; card d1063d31; no migration)

- The knowledge reader renders a note as Markdown (headings, lists, tables, footnotes, highlighted code, in-note anchors including non-ASCII headings). Mermaid diagrams are drawn in an isolated frame, `<iframe sandbox="allow-scripts">` loading `/dashboard/diagram-frame.html`, which nginx serves from one exact location with its own stricter policy (no network, scripts from this origin only, framed only by this origin). The dashboard's own policy and anti-framing headers are unchanged, and Mermaid is loaded only by the frame page, never by the dashboard bundle.
- A note has a full-page reader with its own link, `/dashboard/knowledge/read?s=SOURCE&h=HANDLE`, opened from the reader panel. CLI `relayhall knowledge open HANDLE` prints that link after the same one read `knowledge get` makes, so a handle the caller cannot read gets the same refusal and no link.
- New pinned frontend dependencies: `mermaid` 11.17.2 (frame page only), `highlight.js` 11.12.0 and `marked-footnote` 1.4.0.

### Map: links route through local corridors and never get longer (owner ruling E833; card cf7d9c83; dashboard only, no API change, no migration)

- A link between small projects stacked over a wide one no longer detours through a gap inside the wide project or past its far end: each routing run also considers the gaps of the boxes it can actually meet, and every candidate is still checked segment by segment.
- The local search runs only when the plane-wide corridor would run more than 960 units beyond the plain elbow between the ports, and its route is kept only when it is strictly shorter. A repaired link never pushes another link longer, and the Map's route cache keeps the pre-repair claim of a held route, so Fit and zoom in the same band draw no link longer than before.

### Knowledge sources may declare the note links and list reads (knowledge views slice V1; card cf631cb1; no migration)

- A knowledge source descriptor's `notes` block is now `{protocol_version: 1}` with at least one of `neighbourhood`, `links` and `list`, each exactly `true` when present; before, it had to be exactly `{protocol_version: 1, neighbourhood: true}`. The source list passes the declared flags through. The Notes tab still reads only `neighbourhood`; the links, list and edges relays ship with later slices. No descriptor or default changes: nothing is switched on.

### Knowledge note writes: named targets "shared" and {projectId} (F5 KF-CUT-T, core half; card 5d7859f8; no migration)

- The note propose `target` also takes `"shared"` (the source's shared area) and `{projectId}` (that RelayHall project), relayed to the source as named targets. The core decides no authority: the source resolves a named target to the compartment the opaque `{compartmentId}` form names, with its unchanged checks; the caller's task context is always attested, so `"shared"` in a Task context stays refused. A project write still needs that project's task context.
- REST and OpenAPI, MCP `relayhall_knowledge_note_propose` (schema and description), CLI `knowledge propose --target shared|project:<uuid>`, and docs `api.md`, `mcp.md` and the write-door contract.

## [v1.0.0-beta.145] — 2026-11-12

### Erase one knowledge document through a change request: `knowledge.document_erase` (document door design v1.2 section 10, card DD-7; owner ruling E536; migration 190)

- A new change target `knowledge.document_erase` asks that one original document (`doc/<32 hex>`) of one native knowledge source be physically erased, on the note erasure machinery: the same filing arms (the document's owner Account or its own Connector or Agent, or an administrator with admin reach on the source), the same signed 7-day erasure order and the same receipt route `POST /approvals/{id}/erasure-receipt`.
- The owner is proven from the core's write audit of DOCUMENT commits only (a commit whose intent row carries a document proposal marker); a note erasure now reads note commits only, so neither target reaches the other kind's records. Only the document's owner Account decides, on its own stored login session, with step-up and `knowledge-documents:write`.
- A source's descriptor may declare `erasure: {protocol_version: 1, kinds: ['note', 'document']}`; the core accepts it before any source announces it. A request is fileable only on a source that declares `document`; a handle of a document's derived text is refused `DOCUMENT_HANDLE_DERIVED`.
- The receipt must name both `governor_proposal_titles` and `governor_document_proposals` and carry the run's post-erasure `document_verification` (`{status, basis, failures}`, checked against the source executor's closed lists); a run whose own check failed (the executor's exit 4) is recorded and reads `erased_verification_failed`, with its failures, on the request page and the API, never plain `erased`. The recordable refusal codes are the source executor's document literals. Every reader is told what was erased and that no copy remains reachable through this record; only root and an administrator session read whether the bytes were retained because another record references them (`bytes retained: referenced elsewhere`). The dashboard request page shows the same section for a document.

### Knowledge documents write door, status route, and CLI upload/download/status (F5 DD-5, DD-6; owner rulings E536, E789; no migration)

- Streaming raw document upload (`PUT /api/knowledge-writes/documents/propose`), shared `POST /api/knowledge-writes/{propose,preview,commit}` with `kind: "document"` (including document `action: "retire"` and owner quarantine release `action: "review-release"`), and document digestion status (`POST /api/knowledge-sources/:id/documents/status` on `knowledge-contents:read`).
- New delegable scope `knowledge-documents:write` (Agent mint-only; user role base; route allowance to `knowledge-contents:write` strictly on `POST /knowledge-writes/{propose,preview,commit}` via `mountedPath`), human act `KD1` (`knowledge.document.review-release`, code-only match `not_released_by_owner`, step-up bound to the proposal `target_id = proposalId`), and deployment-owner standing for `review-release` (§7.5: a parentless human Account holding role `admin` or `orchestrator` and the `root` scope in a stored login session).
- Metadata-only MCP tools `relayhall_knowledge_document_preview`, `relayhall_knowledge_document_commit`, `relayhall_knowledge_document_retire`, and `relayhall_knowledge_document_status`, plus CLI commands `relayhall knowledge upload`, `relayhall knowledge download` (`-o`/`--output`, multi-window reassembly up to 128 windows and full SHA-256 verification before atomic file replacement), and `relayhall knowledge status`.

## [v1.0.0-beta.144] — 2026-11-11

### "Mine" covers your Connectors and Agents (owner ruling E826; card f6325cbb; no migration)

- "Mine" on the Task surfaces (`GET /tasks?mine=true`, the board, ids, aggregates and `GET /tasks/graph`; MCP `relayhall_task_graph` `mine`; CLI `--mine`; the dashboard filter) now means My work for the caller and every principal under it: an Account's Connectors and their Agents at any depth, a Connector's own Agents. The roles are the Timeline's `scope=mine` rule: Assignee or claimant, account owner, creator, Shepherd, Verifier, and a Group owner the caller stewards.
- Authorization is unchanged: the filter only narrows the rows the caller may already read. The walk goes down from the caller only; a Connector or Agent never reads its parent Account's tree.
- Dashboard: a live update under Mine that is not plainly the viewer's goes to the bounded reconcile instead of being dropped.

### Dashboard home: the section cards pack as masonry (owner ruling E825; card cb9b3624; dashboard presentation only, no API change)

- A short home section card no longer leaves a tall gap under it: each card keeps a fixed column (by its id, for two and for three columns) and starts right under the card above it. A busy board's section is shorter (1962 to 1390px at two columns, 1389 to 1005px at three) and never taller than the plain grid.
- Placement never depends on a card's height, so a card whose data arrives late moves no other card to another column. The DOM, tab and screen-reader order, the gap tokens and the one-column phone layout are unchanged; without ResizeObserver the plain grid stands.

### Dashboard home: "Currently working on" shows 8 Tasks first (owner ruling E828; card cb9b3624; dashboard only, no API change)

- The panel shows the first 8 in-progress Tasks in the same order, then **Show N more** (N = the rest), which expands the list, and **Show fewer**, which collapses it. The heading keeps the full total; with 8 or fewer there is no button.

## [v1.0.0-beta.143] — 2026-11-10

### Notes D-2: the note write door (card 0a42b17d; notes design v1.2 §3 and §4, owner rulings E498, E499 (2))

- `POST /knowledge-writes/propose` (MCP `relayhall_knowledge_note_propose`, CLI `relayhall knowledge propose`) takes a note body of up to 256 KiB, an optional `retire` (with `revisionOf` and `expectedRevision`; the note is retired, never deleted), an optional `nonce` (1–128 printable ASCII characters; a retried propose returns the same proposal) and an optional `links` list of the sealed note handles the body cites as Markdown links whose target is `rh-handle:` and the handle.
- Governed links in the body are checked before anything is sent: a note handle must be listed and of the same source; a Report link `relayhall:report/<id>@<content_hash>` and a Task link `relayhall:task/<id>@stream:<entry id>` must be readable by the caller exactly as the board would read them (the `reports:read` / `tasks:read` ceiling, then the object authority), else `link_not_readable`; a Report whose `content_hash` is null, a hash that is not the Report's, or an entry of another Task is `link_revision_invalid`; a missing revision is `link_revision_required`.
- The signed write assertion carries `via` (`session` for a browser login session, `connector` for a Connector or a CLI login, `agent` for an Agent); the source stamps `authority: human-authored` only for `session`.
- New source refusal codes pass through: `link_not_readable`, `link_revision_required`, `link_revision_invalid`, `unsupported_on_target`.
- Deploy order (no 502 in either order): all of this is spoken only to a source whose registered descriptor declares `knowledgeSource.write.door_revision: 2`. A source without it keeps the pre-D-2 door: a 32 KiB body inside a 64 KiB request, no `via`, and `retire`, `nonce` and note links refused `content_invalid` by name before anything is sent. Register the `door_revision: 2` descriptor version only after the source and its gateway accept 1 MiB write requests.
- Four planes: REST/OpenAPI, MCP and the CLI carry the new fields; the dashboard has no note editor yet (notes design §8, "later").
- `scripts/knowledge-write-door-mutations.py` (full tier): one control per guard above, each red on exactly its declared tests.

## [v1.0.0-beta.142] — 2026-11-10

- CI: the full tier's ring drill moved to the blueprint controls job so the drill job stays inside its time limit.

### Dashboard visual leftovers, batch 1 (presentation only, no API or behaviour change)

- Home › Active Projects: a long unbroken project name wraps inside its card instead of running past it; the percentage keeps its own width beside it.
- Access manager › Group directory bindings: the table has its own four-column layout, like the Identity providers table. Every column keeps a content floor, the External group reference field fills its column, the Bind button stays inside the table at 1280 and wider, and the rows collapse to two columns and then one on the width the table really has.
- Create Project › Owner and a credential's Transport selector (My connections › Edit permissions) are the shared themed select; the form's own field styling no longer paints over it.
- A custom accent's hover and active fills are always visibly different from the accent and from each other, wherever the contrast pairs allow it. A dark accent in relay-dark (a deep red, for example) used to get the same colour for all three, so a pointer or a press showed nothing. Contrast is unchanged: the on-fill ink stays at 4.5:1 and each fill at 3:1 on the surface.

### The built-in default knowledge connector on a fresh install (owner rulings E543, E820; design amendment F14-DKC, no migration)

- `GET /knowledge-source-administration` and `GET /knowledge-source-registrations` carry `defaultConnector`: RelayBrain (slug `relaybrain`, profile `solo-compose`, plugin `relaybrain`, credential reference NAME `knowledge-source/relaybrain`, default endpoints on `relaybrain-gateway:8443`, no write endpoint), derived on every read from the Services, registration and grant tables. Nothing is seeded. Its `status` is `available`, `registered-pending-operator`, `core-side-ready` (the core holds the bearer and has signed a lifecycle generation, nothing more) or `by-hand`; it carries `serviceId`, `origin`, `trustMode`, `pinnedCertificate`, `credentialResolves`, `credentialEntryConflict` (an entry placed under the name before registration: a problem, registration would refuse), `lifecycleExport` and six `setupSteps`. The core ticks only steps it can see; the two only the RelayBrain host observes are `hostOnly` and never ticked. Each source and registration row gains `builtInDefault` (true iff its slug is `relaybrain`). The same gates as before decide who reads; no route, scope or authorization file changed, and no principal, credential or grant is created.
- Dashboard: Knowledge, Sources shows a RelayBrain card after the board's own source while it is available (the six steps with copy buttons, a link to `/settings/services?connector=relaybrain`, and the plugin's settings when installed); a registered `relaybrain` source is badged "Built-in default connector". Settings, Services shows the checklist banner and **Use RelayBrain defaults**, which fills in the slug only; the registration form gains an optional slug field.
- MCP: the concise answers of `relayhall_knowledge_source_administration_list` and `relayhall_knowledge_source_registration_list` start with the default connector's status and next step (as data); detailed answers carry the whole envelope. Stated omission (E537, E549): registering the source and replacing its certificate stay off MCP.
- CLI: `relayhall knowledge-sources admin` and `relayhall knowledge-source-registrations list` print the default connector (and, with no registration yet, its six steps).
- `setup.sh`: the first-run Next Steps name the default connector; `./setup.sh --with-default-knowledge` is a read-only host check that prints the six steps; `sudo ./setup.sh --with-knowledge-exporter` may leave out `--service` when exactly one published, registered `relaybrain` Service exists, after a y/N on its name, endpoint and pinned fingerprint.

## [v1.0.0-beta.141] — 2026-11-10

### Dashboard home: sections side by side, a shorter page (owner ruling E802; dashboard presentation only, no API change)

- The home page's section cards (Needs your action, Reports, Currently working on, Activity, Active Projects, System Status) now share one responsive grid instead of each spanning the whole page: one column on phones and narrow windows, two from 44rem of page width (tablets, desktop with the sidebar open), three from 78rem (wide screens, or the sidebar collapsed). The column count follows the width the page has, not the viewport, so collapsing the sidebar is taken into account. Cards keep their own height, and the cards are placed row by row in their existing order, so reading and keyboard order follow what is on screen.
- Tighter spacing from the existing spacing tokens: the page no longer adds a second inset inside the app shell's, the greeting band is shorter, and the section cards use one step less inner padding. Below 1280px the page starts below the floating menu button. At 1440px the page is about a third shorter.
- Every section, heading, landmark and read is unchanged; no permission or behaviour changes.

### Map: live updates no longer flash the connections (owner ruling E804; dashboard only)

- A Task or Subtask change arriving live no longer redraws every connection on the Map. Before, each update threw away every routed path, drew all of them as dashed placeholders with "Calculating connections…", and routed the whole Map again. Now a route is kept in a cache under its relationship and both ends' positions: an update that moves nothing re-routes nothing, and the paths on screen stay exactly as they are.
- When cards do move, only the connections whose ends moved, or that a newly placed card now sits on, are routed again; every other path rides along unchanged. The old path stays drawn until its new route is ready.
- A burst of updates is routed once: routing waits until changes have paused for half a second (and at most two seconds while they keep coming). Routing still runs in its background worker, off the page's main thread. "Calculating connections…" now appears only while a view is routed for the first time.

### Map cards: the Subtask bar by state, and every tile opens in a new tab (owner rulings E795, E796, E797)

- A Task card on the Map now draws its Subtask bar exactly as Task detail does: one segment per state (completed, skipped, to be reviewed, in progress, stuck) on the not-started track, with Task detail's colours. Both bars read one table (`SubtaskProgressBar`), so they cannot drift. The bar's accessible name says every state it shows ("3 of 7 subtasks done: 2 completed, 1 skipped, 1 in progress, 3 not started"), and the Map legend explains each segment.
- `GET /tasks/graph` (REST, and MCP `relayhall_task_graph`, which dispatches through the same route; described in `docs/api.md` and `docs/mcp.md`, as the route has no OpenAPI schema) adds `progress.byStatus`, the count of Subtasks in each state, beside the existing `done` and `total`. It is read in the same query over the same authorized Task ids; no new read, scope or authorization. The graph's ETag now rotates when a Subtask changes state with `done` unchanged.
- Every Map tile that opens a page is now a real link: a Task card and its far-zoom shape to the Task's page, a Project tile to the Project's page, a Phase tile to the Phase's page. Middle-click, Ctrl+click (Cmd+click on macOS) and the browser's "Open link in new tab" open it in a new tab; a plain click opens in place as before, and a drag still pans the Map and opens nothing.
- A Project or Phase tile opens its page on a plain click (before, a click only selected it); focusing it still selects it and lights its chain. A tile whose Project or Phase the Map cannot name (Tasks with no Project or no Phase, or a Project name two Projects share) keeps its selection control.

## [v1.0.0-beta.140] — 2026-11-10

### Erase one knowledge note through a change request: `knowledge.note_erase` (note erase design v1.4; owner rulings E784-E786, E794; migration 189)

- A new change-request target asks that ONE note of ONE native knowledge source be physically erased. It names the source as `targetId` and the note by `{refSha256}` (the sha256 of its ref) or by `{handle}` (a sealed note handle of that source, unsealed only to compute the sha and never stored); a raw `ref` is refused `422 RAW_REF_REFUSED`. The request stores `{erase: true, refSha256}` and a 20-2,000 character reason, on every filing.
- Who files: the note's owner Account, or its own Connector or Agent, or an administrator holding `services:admin` with admin reach on that source (root, an administrator login session, or an administrator Connector with an admin Grant on the source; never an Agent). The owner is proven from the core's own write audit: a committed (or `commit_unverified`) write of that ref sha on that source, every such row naming one Account. Anyone else, and any note without that proof, is answered `404 TARGET_NOT_FOUND` exactly as an absent note. A source whose descriptor does not declare `knowledgeSource.erasure = {protocol_version: 1, kinds: ['note']}` (a new optional descriptor block, v2 dynamic-opaque sources only) is refused `422 unsupported_on_target`. One request per note is open at a time: pending, or approved with an unexpired order that has not run (`409 NOTE_ERASE_PENDING`).
- Who decides: only the note's owner Account, on its own stored dashboard session, with step-up and `knowledge-contents:write` (decider tier `account`). Root, administrators, the break-glass session and the owner's Connectors and Agents never decide it. The owner deciding its own request (or its own Connector's or Agent's) is the design: that self-decision is lifted for this target only. An administrator's filing is a Decision item waiting on the owner in the Action Center (bell, `GET /notifications/actions`, `GET /notifications/actions/owner`, `relayhall_action_items_list`, `relayhall actions`), content-free on a bearer.
- Approving it erases nothing and dials nothing: the decision signs an erasure ORDER with the knowledge assertion keyset under its own token type `rh-knowledge-erasure-order+jwt` (claims `iss`, `act`, `aud`, `rid`, `src`, `rsh`, `iat`, `nbf`, `exp`, `jti`; valid for 7 days), records its nonce in the emitted-nonce set inside the decide transaction, and writes `applied_effect.order` with the signed order. Without the keyset the decision is refused and nothing is written. The signed order is returned only by the session reads under `/approvals` (to the owner, root and administrators); the requester's status read on REST and MCP, the decision's event and its audit row never carry it. A person runs the order on the source's host.
- `POST /approvals/{id}/erasure-receipt` (login session of the owner, root or an administrator, step-up `knowledge.note.erasure.receipt` bound to the approval) records the run's receipt envelope, verified against the order (request, source, ref sha, the receipt ref's sha, order nonce and key id, the canonical receipt sha256 and the receipt id), keeping only the receipt id and sha, the close time, the backup and WAL-archive deadlines, whether shared bytes were retained and the residual `governor_proposal_titles`; or one refusal code from a closed list. The request page shows the residuals (the receipt's residuals, host snapshots, past titles in the source's write-proposal records) before and after the run, and the order's state (`ordered`, `refused`, `lapsed` after its expiry, `erased`).
- Planes: filing on the dashboard, REST (`POST /delegation/access-requests`, `POST /approvals/requests`), MCP (`relayhall_access_request`) and the CLI (`relayhall access-request file --target-type knowledge.note_erase`). Deciding, reading the signed order and recording the receipt are dashboard and REST session acts only: never on MCP, and not CLI hand-off acts in this version (the type is unrendered, `HANDOFF_KIND_NOT_RENDERABLE`). The CLI's read-only Action Center command `relayhall actions` gains the name `relayhall action-items`. The target is excluded from every revert (lifetime `keep` only).
- The recordable refusal codes are the source executor's own printed strings, byte for byte: its ten order verification codes, `unknown reference`, `order ref_sha256 does not match ref`, `erasure needs a tombstoned head: retire the live note first`, and the two run-level request checks `order ref_sha256 does not match existing request` and `order request_id mismatch`. Recording one changes no authority; it marks the order refused with that code. Configuration, host and database messages the executor prints are not recordable.
- The dashboard's request page and the decider's drawer show the note's facts (source, the first 12 hex of its ref sha256, compartment, first commit, filer), the order's state (`not decided`, `ordered` until its expiry, `refused <code>`, `lapsed`, `erased` with the receipt id), and the three residual lines, before the decision and after the run (with the backup and WAL-archive deadlines once the receipt holds them). The signed order is shown, with a copy control, only where the session point read returns it and the server names the viewer as the note's owner, root or an administrator (`decision.noteErase.mayHandleOrder`). The same people record the run's receipt envelope or a refusal code from a step-up form that posts `POST /approvals/{id}/erasure-receipt` and shows the API's error codes as they are.
- An erasure order is signed only under an active key id of 1-64 characters of letters, digits, dot, underscore or hyphen; any other is refused at the decision `503 ERASURE_ORDER_KID_INVALID`, and nothing is written. Two concurrent filings on one note are serialised inside the filing transaction (an advisory lock on the source and ref sha, then the open-request check again): exactly one is filed.
- Migration 189 restates `approvals_target_type_check` with 71 target types (187's 70 plus `knowledge.note_erase`). The owner approved it by sha (owner ruling E799).

## [v1.0.0-beta.139] — 2026-11-10

### Dashboard visual fixes A (owner ruling E802 items 1–4; presentation only, no API or behaviour change)

- Access manager › Identity providers: the table has its own column layout. The Declarations badges wrap inside the widest column instead of running under the Discovery column, the three actions (Check connection, Allowed groups, Step-up) stack as one group, and the rows collapse to two columns and then one on the width the table really has, not the window's. Every column keeps a content floor and the first collapse starts at the sum of those floors, so the Status pill never runs over Declarations on a wide screen. The bind select (Identity provider) and the "Allow a group" select are the shared themed select.
- Access grants › Current grants: the rows collapse on the list's own width, so the Edit and Revoke pair is never cut off and nothing runs outside the card; as a last resort the table scrolls inside itself, never the page.
- Identities › an identity: links (Connectors, parent, audit log) use the accent link colour, and every scope is the same scope chip the Access manager and the approvals queue use.
- Project › Access & capabilities › Project owner: the "Assign, transfer or clear owner" selector is the shared themed select, so it follows the theme like every other select instead of a white native box.

### Dashboard visual fixes C (owner ruling E803; presentation only, no API or behaviour change)

- Settings › My connections: every connection row has one composition — name and kind, last seen and state on the first line, the actions on their own line beneath — whatever the name's length. A Main connection's keys are a padded block with one row per live key, and every scope list (the keys' scopes and the Advanced tab's issued and effective scopes) is a row of the same scope chips the Access manager uses. The text inputs and selects use the shared form fields.
- Settings › Appearance: a custom accent colour now drives the whole accent family, not only filled buttons: accent text and labels, links, chips and soft fills, hover and active steps and the focus ring follow it in the dark and light Themes (high contrast keeps its own accent, as before). Each derived colour is kept inside the contrast pairs the design system declares for it, moving towards the Theme's own ink only as far as a pair needs. The live preview derives the same family for the Theme it shows, so its Sign in label follows the accent too.
- Sidebar: the Orb (Activity Status) sits on a dark stage in the light Theme, so its light particle cloud no longer washes out on the pale rail; the dark and high-contrast Themes are unchanged.
- Rendered Markdown (Project Charter, its version view and the About page's team notes): lists are indented and paragraphs keep their spacing, so numbers and bullets no longer sit on the card's edge. The Charter's Versions, Edit and Request a change actions are one button size.

## [v1.0.0-beta.138] — 2026-11-10

### Each Phase has its own page inside the Project page (owner ruling E797; dashboard only, no API change)

- A Phase now opens at `/projects/<id>/phases/<phaseId>`, drawn inside its Project's page: the Project heading and section navigation stay, Phases is the current section, and "Back to Phases" and the browser's Back return to the Project's Phases list. A deep link and a reload open the same Phase.
- The page shows the Phase's name, goal and description, its Tasks (the Project Work view's read narrowed to the Phase, with the same rows), and the Phase form. The Phases list and the Phase page now share that one form: the same fields, validation, `PATCH /phases/{id}` update, default Verifier field and change request for the goal.
- The Phases list names each Phase as a link to its page; Edit, Archive and Delete stay in the list.
- A Phase the reader cannot read (400, 403 or 404), an unknown id and a Phase of another Project all show "Phase not found", with nothing of the Phase in the heading or the page title and no Task read behind it. Focus moves to the page heading.
- Four planes: presentation only. The Phase reads and the update already exist on REST/OpenAPI, MCP (`relayhall_phase_get`, `relayhall_phase_update`) and the CLI (`relayhall phase get`, `relayhall phase update`); no route, scope or authorization changed.

### The Knowledge page has a Notes tab (card 6f1e7d16, slice D-5; no migration)

- The Knowledge page shows a **Notes** tab when at least one knowledge source you may search says it supports note links (`notes: {protocol_version: 1, neighbourhood: true}` in its description). `GET /knowledge-sources` now passes that flag on for such a source; nothing else in the answer changed.
- The tab lists maps of content (MOCs) and authored notes (session, decision, architecture, how-to and general notes) through `POST /knowledge-queries` under your read scope, narrowed by note type and source, with a compartment filter that only narrows what is shown. A note's title opens it in the same reader the Search tab uses.
- **Explore links** on a note, or a sealed handle typed in, shows the note's neighbourhood through `GET /knowledge-contents/neighbourhood`: its outbound links and backlinks to depth 1 or 2, up to 24 per page with more loaded on request, a walk trail to step into a neighbour and back again, and the note's readable Report and Task references with the revision each one cites. Notes, Reports and Tasks you cannot read are never counted or marked.
- Four planes: the neighbourhood read already exists on MCP (`relayhall_knowledge_note_links`) and the CLI (`relayhall knowledge neighbours`); no route, scope or authorization changed.
- The connector bootstrap Skill (`relayhall-connector-bootstrap`), `docs/knowledge-search.md` and `docs/connector-onboarding.md` now describe how sessions keep notes: one `session` note per Account, Project and bound Task or Connector; the Project's MOC updated once, at a session's end, and never wider in audience than the narrowest note it links; note links written as `rh-handle:<sealed-handle>`, Reports and Tasks cited with their revision, and `[[wikilinks]]` left as plain text.

## [v1.0.0-beta.137] — 2026-11-09

### Project detail is a full page with its own link (owner ruling E792; dashboard only, no API change)

- A Project now opens as a full page at `/projects/<id>`, like Task details, instead of a window over the Projects list. The page carries the Project's name, its status and actions, and a section navigation on the left: Overview, Work, Resources, Records, Access & capabilities, Charter and Phases.
- Every sub-view has its own address under the Project's link (`/projects/<id>/work`, `/resources`, `/records`, `/access`, `/charter`, `/phases`), so a deep link and a reload open the same sub-view, and Back from the Charter or Phases returns to the same Project rather than to the Projects list. Focus moves to the page heading on every move.
- Every entry point opens the page: the Projects list cards (the card's name is a real link), Blueprint results and ledger rows, the activity timeline, Report cards and Report details, and the approval queue's Charter and Phase links. The old `/projects?open=<id or name>` address redirects to the page and replaces its history entry; links that only know a Project's name (the task card badge, Reports without a project id) still use it.
- The page reads the same `GET /projects/:id` and the same sub-view reads as before. A Project the reader cannot read shows "Project not found" on every sub-view, on a deep link and after a reload, exactly as the API conceals it, and nothing behind it is requested.

## [v1.0.0-beta.136] — 2026-11-09

### Role promotions narrow every live credential of an appointed Main (RF-4 slice C; owner ruling E776; no migration)

- A role promotion now narrows the scopes the new role adds on every live credential of the Account's appointed Main Connectors, stamped or not: an mcp-pinned key issued before the appointment and an old key with no seeded stamp and an empty narrowing no longer gain them. With the derivation switch on, those keys stay at what they held; a demotion and a later re-promotion give nothing back; a widening still needs an explicit authority edit with step-up. Revoked and expired keys and keys whose rotation grace has lapsed are left alone, and a key that holds only `holds:write` gets no narrowing. This applies whether the switch is on or off; with it off, a key still holds exactly what it held before the promotion.
- The pre-switch seed script (`backend/scripts/seed-main-narrowing.js`) still seeds a key whose only narrowing came from a promotion: such a key records what the promotion added in `metadata.promotion_narrowed_scopes`, and rotation copies the record. A stamped key, or a key with a narrowing beyond that record, stays decided, so a scope the owner lifted stays lifted.
- An authority edit that takes an appointed Main's key off `holds:write` (owner ruling E773) now writes the narrowing that keeps the key at the scopes the edit requested (the role's scopes minus the requested ones) and stamps it decided. Before, such a key started deriving its whole Account role with the derivation switch on, `*:admin` scopes included. An earlier narrowing on a scope the key already stored stays; a scope the edit adds beyond the stored list is the edit's decided widening.

### Full tier: `live_gates` split in two (CI wiring only; no product change)

- The full-tier job `live_gates` outgrew its 150-minute limit once the review fix batch wired more live suites into it, so the later steps never ran. The change-request target drills, the F2-MAIN live suites and the RF-4 Main key seeding steps now run in a new job `live_gates_targets` (own PostgreSQL service, same set-up steps, timeout 150 minutes); `live_gates` keeps the rest (timeout 120 minutes). Every gate step keeps its name and appears once.

## [v1.0.0-beta.135] — 2026-11-08

### Role promotions narrow every seeded credential (RF-4 slice B; owner ruling E755; no migration)

- A role promotion never widens a key already seeded with a narrowing: the scopes the new role adds are narrowed on every live seeded credential of the Account's appointed Main Connectors, in the role change's transaction, on both doors (`POST /principals/:id/role` and an approved `identity.role` change), with one `credential.edit` audit row per credential (`seed: E755`). A credential is seeded when it carries the seeded stamp (so a key seeded to, asked for, or lifted to the whole role, whose narrowing is empty, is included), when its narrowing is non-empty, or when it is an OAuth-issued token. Widening such a credential needs an explicit authority edit. A scope narrowed this way stays narrowed through a demotion and a later re-promotion; it comes back only with a new explicit authority edit. An unstamped key with an empty narrowing (an mcp-pinned key, which derives in full) is left as it is.
- The same promotion keeps a transitioned OAuth Main's live transition receipt in step: the receipt gains what the new role adds whether or not a live token is left, so a fresh OAuth code exchange or a re-authorization after the promotion derives no scope the narrowed token lacks. The `principal.role.changed` audit row names the receipts it narrowed (`narrowedReceiptsOnPromotion`).

### Every appointment door seeds the Main keys; the derivation switch is checked at boot (RF-4 slice B; owner rulings E717, E697, E703; no migration)

- The OAuth Main transition (`POST /principals/:id/owner-control/oauth-transition`) now seeds the Connector's existing `any` and `api` keys to their stored lists in its transaction, as the owner-control route and an approved `identity.main_appointment` change already do; the review shows each key as it will be after that seed. OAuth tokens follow the transition receipt and are not seeded.
- The seed covers keys in rotation grace, which are still accepted, and measures each key against the Account role's whole delegable set.
- A key whose narrowing has been decided (by a seed, by the narrowing of a new key on an appointed Main, or by an edit of a Main key) carries `metadata.narrowed_scopes_seeded_at`, and rotation copies it. The pre-switch seed script (`backend/scripts/seed-main-narrowing.js`) never changes a stamped key or a key that already carries a narrowing, so a scope the owner lifted stays lifted. A re-appointment still seeds again (E717).
- Issuing a key on an appointed Main is refused (`503 MAIN_NARROWING_UNRESOLVED`) when its narrowing cannot be worked out, and an appointment whose seed cannot run is refused; a key is never stored or seeded un-narrowed.
- My connections (`GET /principals/me/connectors`) reads the same two OAuth facts as the request path, so its source and effective scopes agree with `GET /principals/me`, MCP whoami and the CLI.
- The audit `scopeSource` of `task.account_disposition` and `principal.owner_control` follows the key (the one resolver), not the switch.
- A live OAuth Main transition receipt is the only source of a transition: the credential-metadata flags (`oauth_main_transitioned`, `oauthMainTransitioned`, `mainDerivation: v1`), which nothing writes, are no longer read.
- The derivation switch is read and validated once at boot, before the server binds: conflicting `RELAYHALL_MAIN_DERIVATION` and `RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT` stop the process, and one line names the mode. A request path no longer throws on a mismatch; it reads the switch as off.
- New full-tier steps: the live suite `npm run test:main-key-seeding` and `scripts/main-key-seeding-mutations.py` (seeding, resolver and narrowing controls).

## [v1.0.0-beta.134] — 2026-11-08

### Main key edits with the derivation switch off; role promotions (owner rulings E754, E768, E755; no migration)

- With `RELAYHALL_MAIN_DERIVATION` off, every edit of an appointed Main's key is measured against what the key holds (its stored scopes minus its narrowing), as at beta.128: a requested scope it does not hold is added to the stored scopes, a held scope the request leaves out is narrowed, and a request that does both is one act that does both (a widening, with step-up and a lifetime). A remove-only request is a narrowing. The size of the request never changes this. The Main's own authority-edit ask, the change request `credential.scopes`, the decider's view and the dated revert measure the key the same way. With the switch on nothing changes.
- A role promotion never widens a key already seeded with a narrowing: the scopes the new role adds are narrowed on every live key of the Account's appointed Main Connectors whose narrowing is non-empty, in the role change's transaction, on both doors (`POST /principals/:id/role` and an approved `identity.role` change), with one `credential.edit` audit row per key (`seed: E755`). Widening such a key needs an explicit authority edit.
- The same promotion keeps a transitioned OAuth Main's live transition receipt in step: the narrowing it adds to the keys is added to the receipt (and a receipt that already carries a narrowing gains what the new role adds), so a fresh OAuth code exchange or a re-authorization after the promotion derives no scope the narrowed token lacks. The `principal.role.changed` audit row names the receipts it narrowed (`narrowedReceiptsOnPromotion`).

### A bearer cannot restore an archived Task through another door (card RF-5; no migration)

- A bearer's status move out of Archived is a restore whichever door sends it: the generic edit (`PATCH /tasks/{id}`, also sent by `relayhall_task_move` and the CLI's `move`) and the batch edit (`PATCH /tasks/batch`). It meets the same check as `POST /tasks/{id}/unarchive`, under the Task row lock: a Connector or Agent without account control of the Task is refused `403 TASK_ARCHIVE_FORBIDDEN` and the Task stays archived; the Account's own Main passes, as it does on the restore door. Human sessions are unchanged.
- The human-act catalogue names the new doors, `T14` (generic edit) and `T15` (batch edit), each with the standard refusal and a fileable `task.archive` restore request. A batch row refused by the archive check now carries `code: TASK_ARCHIVE_FORBIDDEN`, so its block names the act (`T11` archive, `T15` restore).
- A census (`taskRestoreDoorsCensus.test.ts`) derives the writers from `TaskManagerDB`, the REST doors from the routers the server mounts, the MCP doors from the MCP tool list and the CLI doors from the CLI source, and is red for a door out of Archived that no restore row names.

## [v1.0.0-beta.133] — 2026-11-08

### Action for operators: identity-provider secret variables (no migration)

- An identity provider's secret variables (`clientSecretEnv`, `clientPrivateKeyEnv`) must now be named `RELAYHALL_IDP_SECRET_<NAME>`. Rename every such variable in the deployment environment before filing.
- A pending `identity_provider.policy` change request that names any other variable is refused at decide (`INVALID_SECRET_ENV_REF`) and must be filed again with the new name. Identity providers already stored are unaffected.

### Change-request deciders are no weaker than the direct door (design 8.3; no migration)

- Every change-request target's decider is now at least as strict as the act's direct door, and the apply runs the direct act's own code as the decider. Root-only doors are decided by a root session only: `identity.terminate`, `personality.rows`, `identity_provider.policy`, `appearance.change`, `webhook.change`, `litellm.change`, `notification.endpoint`, `directory_group.reference`, `profile.definition`, `group.home_pointer`, `identity.home_group` and `task.native_quarantine`.
- New decider tier `account`: `identity.main_appointment` and `connector.hold_enrolment` are decided only by the Account the change is about, on its own stored session, never by root or an administrator for it. A Main appointment applies through the owner-control door's own core (the OAuth-origin gate, the E717 key seed, the audit row and the read-cache publish); Budgets enrolment and leave apply through the enrolment service's own core.
- `task.owner_completion` applies only for a decider with account control of the Task (or, for a whole Task, its independent Verifier in review), and the audit names the Account that controls the Task. `connector.register` refuses an approval that registers under another Account unless root decides it, and bounds the first credential by the decider's own scopes. `connector.hold` never applies a clear (a person releases a hold).
- `knowledge.repository_register` is decided by root or an administrator, and the repository applies run as the deciding session's own authorization and scopes, never as a synthetic root actor; the decider's tier, declared self-decision mode and required scopes are re-checked for every target in the table, including those without a runtime apply.
- A target's declared `selfDecision` mode is enforced at runtime, and a family module that re-declares a seeded target with a different decider refuses to load. The owner tiers of `project.owner`, `charter.revision`, `task.roles`, `task.access`, `phase.access`, `knowledge.repository_attach` and `knowledge.repository_unregister` now also require the scope their direct door requires.
- `identity.terminate` refuses a termination whose subtree holds the decider and one that would leave no active root Account.
- `identity_provider.policy` reads a provider secret only by a reference in the `RELAYHALL_IDP_SECRET_` namespace, at filing and again at decide, with one refusal that does not depend on whether a variable exists.
  **Action for operators:** rename every provider secret variable a change request names (`clientSecretEnv`, `clientPrivateKeyEnv`) to `RELAYHALL_IDP_SECRET_<NAME>` in the deployment environment. A pending `identity_provider.policy` request that names any other variable is refused at decide (`INVALID_SECRET_ENV_REF`) and must be filed again with the new name. Identity providers already stored are unaffected: their secrets were stored at apply and are not re-read.
- A census test derives every target's direct doors from the human-act catalogue and the scope map and fails when a decider is weaker.

### CI wiring and test honesty for the F2-MAIN live suites (review batch, card 9981e981; no migration)

- Each of the thirteen live suites of the Main derivation train that no tier ran (`S0`-`S6`, `T2a`-`T3d`) is now a named full-tier step with its own `npm run test:*` script (`S1`, `S3` and `T2a`-`T3d` had none), registered in `scripts/ci-gate-steps.txt`; both forges carry the same workflow.
- A live suite that may be picked up by a plain jest run now follows one rule (`support/liveSuiteDatabase.ts`): it skips only when nothing live was asked for, and fails, naming the database only (never the URL or the password), when `RELAYHALL_LIVE_REQUIRED` (set by every full-tier step) or an explicit `RELAYHALL_TEST_DB_URL` asks for it and the database is missing or unusable. The CI service database `relayhall_ci` is accepted by `S1`, `T2a`, `T2b` and `T3a`.
- A census (`liveSuiteCiWiringCensus.test.ts`) reads the suite files, the full-tier steps, the npm scripts and the jest ignore list, and is red for a live suite no full-tier step runs or a skippable one run without `RELAYHALL_LIVE_REQUIRED`.
- Test fixes: the Group vocabulary check derives both sides from the constant and the live CHECK; the E705 appointment step-up test dropped by a merge is back; the human-act catalogue validator is fed bad rows; the notification-delivery check asserts its exact status; the lifecycle-policy coverage reads the `...Within` body that carries the mutation.
- Mutation drills: the Group roles drill and the change-request target drill are re-anchored on the code they now measure, so every control runs.

### Automated Verifier: a failing Report is superseded only through a recorded link (review fix RF-2, card `3ed090df`; owner ruling E752; no migration)

- `TaskReviewerService` no longer treats a failing test/build line as resolved because of a Report's title, summary or section heading, or because the line calls itself historical; the fixture-fitted phrase list is gone. A line that itself says the check then passed is still resolved in place, as before the disposition contract.
- An older failing Report is superseded only through a supersession link the server recorded: a Task Reference of kind `report` whose `metadata.supersedesReportId` names it, pointing at a clean Report created after it. A newer Report with one positive line, a recorded rejection, an archived status, an older commit SHA or prose naming the Report no longer supersede it (an older Report saying `jest: 3 tests failed` and a newer one saying only `lint passed` now reject again).
- Recording a supersession link is a verify act (owner ruling E762): only the Task's Verifier or the account owner/Main may write it. The point stage classifies the write as `verify` (`403 FORBIDDEN` without it) and the handler refuses an implementation seat (claimant/Assignee, executing Service, finisher, implementer Agent and their chains) or any other caller, administrators included (`403 SUPERSESSION_LINK_FORBIDDEN`); a plain Task Reference keeps its Task write authority. The Verifier honours a stored link only while its recorded writer still holds that standing, so a row written by an implementer, directly or before this rule, is ignored. `GET /tasks/{id}` carries the caller-scoped `supersessionLinkAccess` display hint, and the dashboard offers **Mark superseded** only when it is true.
- `POST /tasks/{id}/references` (and `relayhall_task_reference_create`, which dispatches through it) refuses a supersession link by name, `INVALID_SUPERSESSION_LINK`, unless both are live Reports, the superseded one is already linked to the Task and the superseding one was created after it; `dryRun` runs the same checks. Same route, same Task authority on every plane: the CLI gains `task-reference add --supersedes REPORT_ID`, and the dashboard's Verifier evidence panel gains **Mark superseded** beside a current failure.
- New live suite `npm run test:reviewer-supersession` runs the Verifier's Report read (the `task_references.target_id` UUID join), the link writer and reader, and a dry-run review on a disposable PostgreSQL.

## [v1.0.0-beta.102] — public beta

### F2-MAIN: Account-role derivation, narrowing, OAuth transition, and full 70-target change-request vocabulary (`S1`–`S6`, `T2a`–`T2b`, `T3a`–`T3d`; owner rulings E454, E689, E695–E721, E737; migrations 180–188)

- Added the remaining 31 change-request target types across `S1` (`180_main_s1_tranche1_targets.sql`), `T2a` (`182_main_t2a_task_targets.sql`), `T2b` (`183_main_t2b_registry_targets.sql`), `T3a` (`184_main_t3a_identity_targets.sql`), `T3b` (`185_main_t3b_config_targets.sql`), `T3c` (`186_main_t3c_rest_targets.sql`), and `T3d` (`187_main_t3d_e716_targets.sql`), bringing `approvals_target_type_check` to all 70 target types in full by name, with foreign task archive closed to bearers (`E702`) and Main appointment gated by single-use `principal.owner_control` step-up (`E705`).
- Added `principal_credentials.narrowed_scopes` (`181_principal_credentials_narrowed_scopes.sql`), the `scopesInForce` Account-role derivation resolver gated on `RELAYHALL_MAIN_DERIVATION` (`S2`), narrowing and `E697`/`E717` non-MCP Main credential seeding (`S3`), `mainAccountRole` task-lifecycle resolution (`S4`, `E696`), OAuth Main transitions (`188_oauth_main_transitions.sql`, `S5`), and full scope-source and narrowing disclosure across `/principals/me`, MCP, CLI, dashboard, decider views, and audit events (`S6`).

### Retire legacy `/tasks/notifications*` and `/dashboard/activity` endpoints (DV `48095ad2`; owner ruling E394 §5; no migration)

- Removed the legacy `/tasks/notifications*` and `/dashboard/activity` routes, `NotificationHistoryService` polling helpers, and associated tests in favor of the unified task timeline and event stream surfaces.

### Review evidence disposition contract separates current failures from resolved historical evidence (DV `acbbefb4` / `bd528a01`; no migration)

- `TaskReviewerService` now classifies linked Report evidence with an explicit
  reviewable disposition (`current_pass`, `current_failure`,
  `resolved_historical`, `conflicting`, `inaccessible`, `informational`) so
  historical failed attempts and resolved qualification findings are
  distinguished from active unresolved failures while preserving all historical
  Reports linked and unchanged.
- Same-candidate conflicting pass/failure signals and inaccessible or restricted
  linked Reports fail closed (`reject`), and prose claims without positive test
  signals continue to fail test-required criteria.
- Dry-run Verifier executions (`dryRun: true`) leave task status, `attemptCount`
  retry budgets, and `reviewHistory` untouched in both persisted state and the
  returned `applied` summary.
- The Task detail Verifier settings section renders current unresolved failures,
  current verification evidence, and preserved resolved historical evidence in
  separate regions with direct Report links.

### Change requests: remaining surfaces and docs (F1 · T3 S9, card 7b012ba6; owner ruling E325; no migration)

- Added `RequestChangeDrawer` and `RequestChangeDrawerButton` (`frontend/src/components/approvals/RequestChangeDrawer.tsx`) so every remaining object and settings surface named in section 9.4 carries a `"Request a change"` entry (Phase edit form, Task detail rail, Report detail, Skill modal, Personality detail page, Identities/Services list and detail, Charter page), `"File a request instead"` on My connections Advanced when a credential edit is refused `EXCEEDS_ACCOUNT_AUTHORITY`, and updated owner-plane prose refusals (`ProjectOwnerPanel.tsx`, `TaskAccountOwnershipPanel.tsx`, `CharterPage.tsx`).
- Extended `frontend/src/a11y.hub.test.tsx` with populated axe audits across all remaining change-request drawer targets (`phase`, `task`, `report`, `skill`, `personality`, `identity`, `charter`, `credential`, Group roles, and My plugins).
- Updated `docs/api.md` and `docs/contracts/knowledge-v2/lifecycle-exporter.md` for the full dashboard surface set, core-table export of `knowledge_compartment_grants` and `knowledge_shared_writers`, and the `shared_notes` precedence rule.

### Human-act refusals, target table and attributed audits (F2-MAIN S0, owner rulings E700, E708, E720; no migration)

- Bearer callers refused at a login-session or role-token gate now receive a
  standard `BEARER_ACT_REQUIRES_SESSION` block (`actId`, `suggestion`, and
  `file` with `targetType`, `fields` and `hint` when fileable today, or
  `notFileable` with `reason`, `plannedTargetType` and `slice` when not) across
  REST, MCP (`errorFromRest`) and the CLI (`cli/relayhall` stderr).
- Change-request targets are registered in `changeTargetTable.ts` through
  `defineChangeTarget` with `FAMILY_SCOPE_MAP` and explicit per-target
  `selfDecision` metadata (`N6`).
- Direct human acts for task/phase access, subtask skip/reject, task/phase/report
  deletion and service retire/descriptor-retire/delete now record attributed
  `audit_events` rows (`E708`).

### Change requests: plugin capabilities (T3 S8, owner ruling E325; no migration)

- `plugin.capability` can be filed and decided: one non-view capability on one
  plugin for one Account, `{capability, expiresAt?}` on the plugin named by
  `targetId`. An ordinary Account asks for itself; root and an administrator name
  any Account; root or an administrator on the dashboard decides, with step-up. The
  capability is checked against the loaded manifest's allow rules; `view` stays
  the default and is not requestable. The table and the target name have been in
  the schema since migration 158, so there is no migration and no CHECK change.
- A non-view capability is now the deployment plugin file's per-Account list OR a
  live `plugin_access_entries` row, at the host proxy (reads and writes), the
  registry's settings and write description, and the plugin backend's effective
  settings read. A row takes effect at the next request with no restart, and
  stops at its expiry whether or not the sweep has removed it.
- A row carries an expiry (default 14 days, at most 90; `keep` refused), a decider
  may shorten it, and the revert sweep or a task terminal removes it while it is
  still the row that decision wrote. Audited `plugin.access.set` and
  `approval.revert`.
- All four planes file: `relayhall_access_request`, `relayhall access request file`,
  REST on `POST /approvals/requests` and `/delegation/access-requests`, and a
  "Request a change" entry on each plugin in My plugins. Deciding stays on
  `/approvals`. **Omission, by design:** MCP has no plugin tool; a capability is
  asked for through `relayhall_access_request` (change-request design section 9.1).

### Change requests: the Group plane (T3 S7, owner ruling E325; no migration)

- Five more targets can be filed and decided: `group.member` (local rows; a
  directory row is refused `DIRECTORY_MEMBERSHIP_MANAGED`, and a local row on a
  directory-bound Group is the audited exception), `group.steward` (owner and
  manager appointment, manager removal; gate (iii): a live owner of the Group
  files and decides a manager row), `group.lifecycle` (create, rename, delete),
  `group.ownership_status` and `profile.assignment`. All five were in the
  vocabulary since migration 158, so the CHECK is unchanged.
- A root session alone decides them, but a manager row, which root, an
  administrator on the dashboard or a live Group owner decides. Filing: root
  and an administrator file all of them; a live owner or manager files a
  membership on its Group; a live owner files a manager row, a rename and the
  ownership status of its Group. Bind and unbind stay out.
- An approved change runs the direct act's own code on the decide transaction
  with the decider as the acting principal; its existing audit row carries the
  decision, and the decision's one step-up is its evidence. The direct doors
  are unchanged.
- A row a request adds carries an expiry (default 14 days, at most 90; `keep`
  refused) and the revert sweep removes it on that date while it is still that
  row. A removal, a lifecycle act and a status change are `keep` only.
- All four planes file: `relayhall_access_request` and `relayhall access request
  file` with `targetType`, REST on `POST /approvals/requests` and
  `/delegation/access-requests`, and a "Request a change" entry on the Group
  roles panel. Deciding stays on `/approvals`, never MCP.

### Blueprints: the creator holds what they created (owner ruling E679)

- A Project created by a Blueprint now carries the ordinary Project creator
  policy on REST, MCP, the CLI and the dashboard alike: read and write to the
  actual authenticated creating principal, its policy audit in the same
  transaction, and the owner recorded as ordinary creation records it. A row is
  written only when it adds access or a delegation source, so an administrator
  session writes none and audits both verbs as held (E407 item 2). No
  management, wildcard, Group or home-group authority is added.
- A plain user with Blueprint use now succeeds where preview said allowed and
  instantiate answered 503 `BLUEPRINT_OPERATION_UNAVAILABLE`. A Connector of a
  plain Account, whose preview answered `project.read` false, now instantiates
  as it can `POST /projects`.
- Preview evaluates the prospective owner and the creator chain test. A legacy
  or inactive creator chain is refused at preview and instantiate with
  `BLUEPRINT_AUTHORITY_REQUIRED`, where instantiation used to go ahead with no
  creator policy at all; `POST /projects` still answers it with 409
  `PROJECT_CREATOR_UNAVAILABLE`.
- Blueprint instantiation runs at READ COMMITTED, so asynchronous last-seen
  telemetry on the caller's principal chain delays the creator's row locks
  rather than refusing with a 409 `ASSIGNMENT_REFERENCE_BUSY`. A real status
  change in flight is waited for and refuses with 409
  `PROJECT_CREATOR_UNAVAILABLE`. A concurrent Project or Blueprint change now
  waits rather than refusing that way too. Blueprint setup keeps its snapshot.
- New: `blueprintCreatorAccessLive.test.ts` under `npm run test:blueprints`.

### Dashboard: the Map explains its colours and line styles (owner ruling E682)

- A "Legend" button on the Map toolbar opens a dialog that names every colour
  and line style the Map draws: connections, task tiles, badges, and project and
  phase regions. Each entry says in words how it looks and what it means, and
  its sample is drawn with the Map's own classes. A test resolves the declared
  cascade of every stylesheet under `frontend/src` against the legend's words
  (importance, specificity, longhands, at-rules, tokens redefined away from the
  theme blocks, and colour written inline in the drawing files) and fails on a
  changed colour or dash that an entry states, or on a painting rule in the Map's
  families with no entry. It reads declarations and draws nothing. Not bound:
  computed values; values set while running, such as a deployment's accent colour;
  styles in `frontend/index.html`, which is outside what it reads; a painting
  property added to a selector an entry already uses, when the entry states nothing
  about that property, such as box-shadow or opacity; the word "faded" on the
  completed row, so `opacity: 1 !important` there stays green; and the meaning
  sentences, so swapping the meaning of two rows or regions stays green.
  `MapLegend.test.tsx` lists what is and is not bound.
- Tasks with high or low priority change appearance. Two `.priority-high` and
  `.priority-low` rules from the Project detail modal reached every task on the
  board and the Map once that stylesheet had loaded; they now stay inside the
  modal, which looks as it did. On the Map a task card with high priority no longer
  takes a teal tint, and one with low priority no longer loses its status tint. The
  H and L chips, on the board and on the Map, now show the chip colours their own
  rule always named: H on green, L on grey. No colour was added.
- The letters on priority chips, on the board and the Map, now use each chip's own
  on-fill colour. An `!important` text colour on the chip used to override it, which
  left U, N and S below 3.5:1 in every Theme. At rest the solid letters U, H, N and
  S now reach at least 4.5:1 in all three Themes. The translucent L chip does on most
  tiles, but reads 4.19:1 on a stuck tile in High Contrast. A completed tile is faded
  on purpose, and there some letters stay below 4.5:1: U in Dark; U, H, N and S in
  Light; and L in Dark (3.64:1) and High Contrast (2.74:1). The on-fill contrast test
  covers the solid chips only.
- Rows say what is drawn today: a line between tasks takes its colour from the
  task it depends on; a rolled-up line between phases or projects has no state
  colour.
- Dashboard only, by ruling. MCP, the CLI and REST/OpenAPI draw no Map, so they
  gain nothing: no new tool, verb, route, scope, field or migration.

### Workers are told where leftovers go: their own Report (10cd42d3)

- The built-in workflow guidance now says, in its Worker paragraph: A Worker does not create Tasks: leftovers, nice-to-haves and findings go in a "Leftovers" section of its own Report, and the human or Orchestrator coordinating the board files them. MCP initialization instructions, the session, Task and Phase Briefs and MCP Task and Phase reads all carry that guidance, so a Worker receives the sentence from the board. `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` say it too.
- The guidance, the packs and `docs/task-orchestration.md` use one constant, and suites hold each of them to it byte for byte.
- The Task Brief's inbox section and the docs now say who files: follow-ups and release blockers of authorised work, filed by the human or Orchestrator coordinating the board, go straight to To-Do in their active Phase.
- Guidance only: no route, scope, field or migration, and no change to what a principal may do. `relayhall_task_create` and its description are unchanged; a principal holding `tasks:write` keeps it. The model-facing text digest moves for the server instructions alone. This is text, not a function, so no plane gains or loses one.

### Knowledge: a knowledge source's configuration is prepared on every plane and decided by root (KA-3, owner ruling E612; migration 179)

- A knowledge Service's owner-plane configuration can now be PREPARED by
  anyone, an agent included, as a change request: target
  `knowledge.source_configuration` on the Service (`targetId`), with change
  `{before, after}`, each an object of the same knowledge owner-plane fields
  (`knowledgeQueryEndpoint`, `knowledgeGetEndpoint`, `knowledgeWriteEndpoint`,
  `knowledgeCoreCredentialRef`, `knowledgeClaimsMode`, `knowledgeSubjectMode`,
  `knowledgeRelevantGroups`, `knowledgeAllowedNetworks`) and `before` the value
  the filer believes each holds now. Filing changes nothing and reads no
  owner-plane value. A secret value is refused `SECRET_VALUE_REFUSED`
  (`deliverySecret` anywhere in the change, or an endpoint carrying URL
  credentials); a field without its `before` value, an unknown field or a
  change that changes nothing is refused by name; a Service that is no
  knowledge source keeps the `service.owner_plane` rule
  (`TARGET_NOT_REQUESTABLE`); a Service the filer cannot read answers as an
  absent one.
- A ROOT session alone decides it (`ROOT_SESSION_ONLY_TARGETS`, K-C6), on a
  stored login session (K-C7: the break-glass session is refused
  `DECIDER_SESSION_KIND`), with one step-up and no fingerprint. An
  administrator who is not root (role operator) sees the item on the hub and
  is refused `APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR` with the step-up unspent,
  her own filing included: administrator self-approval lifts self-decision
  cases, never the standing. The decider edits nothing (K-C15: approve or
  deny as filed).
- At decide every filed `before` field is compared with the live row under
  its lock; one that moved lapses the request `TARGET_CHANGED` (`EDIT_STALE`)
  and nothing is applied. The decision runs the owner-plane act's own code
  (`PATCH /services/{id}/owner-plane`) in the decision's transaction as the
  decider, over the effective row, so the act's own refusals stand (a refusal
  rolls the decision back and the item stays pending); its
  `subscription.configuration.update` audit row now carries the approval id
  and the consumed step-up. The apply refuses `DECIDER_CEILING_EXCEEDED` to a
  session without `root`, which a root decider never reaches.
- The approvals drawer renders the target: the source, every field before and
  after, and each channel credential reference NAME with whether it resolves
  on the server (read for the decider when shown, never stored, never a
  value; the hub item carries `credentialReferences`). Without its facts the
  item is not approvable.
- Migration 179 widens `approvals_target_type_check` with the one type,
  restating migration 178's constraint by name (158, 176 and 178 are not reworded).
- Planes (E537): filing on MCP (`relayhall_access_request`, its description
  updated), REST (`/delegation/access-requests`), the session door
  (`/approvals/requests`, the dashboard's) and the CLI (`relayhall
  access-request file --kind change --target-type
  knowledge.source_configuration --target-id <service> --change-file`).
  Deciding is the dashboard's (and its REST session route's) on a root
  session: never over MCP or a bearer (stated omission, E549/E612), and not
  through the CLI hand-off, which has no renderer for it
  (`HANDOFF_KIND_NOT_RENDERABLE`, the E597 amendment section 4.4.3).

### CLI: decide, revoke, register and change writers through a hand-off you approve in your browser (E550, E549, E560 CS-4)

- New CLI verbs carry the acts the dashboard keeps for a signed-in person with
  a step-up, through the CLI hand-off: `relayhall approvals list`, `approvals
  show <id>` (a read hand-off, one browser confirmation without step-up per
  command), `approvals decide <id> approve|deny` (on approve, `--edits-file`
  carries every field the dashboard drawer sends: `editedScopes`,
  `editedRules`, `editedExpiresAt`, `editedGranteePrincipalId`, `editedKind`,
  `editedTransport`, `editedTargetPrincipalId`, `lifetime`, `editedObject`,
  `editedChange`, exactly as given, and any other key is refused before
  anything is sent; `--change-file` and `--lifetime`/`--revert-at` still work;
  `--reason` on deny), `grant
  bulk-revoke <id>...` (at most 500; the dry run runs on the confirmation page
  and the step-up binds exactly that set), `knowledge source register
  --bundle-file F [--slug] [--allowed-network ...] [--fulfils]` (E549: the
  fingerprint is confirmed on the page and the CLI sends the final body the
  board returns) and `handoff status <id>`. `grant remove <id>` and
  `shared-writers add|remove` now go through the hand-off instead of a
  `SESSION_ONLY` hint and a password step-up.
- The client (`cli/relayhall_handoff.py`, standard library only): it asks with
  your requester credential (an `rh_` credential of your own Connector that
  you enabled as a requester), a PKCE S256 challenge and either a loopback
  listener at exactly `http://127.0.0.1:<port>/relayhall-cli/callback` (or
  `[::1]`) or, with `--no-browser`, the eight-character code you type back.
  It prints the confirmation URL, the pairing phrase (checked against its own
  derivation) and the body digest (RFC 8785), refuses a URL on another origin
  than `--api` (`HANDOFF_URL_FOREIGN`), exchanges with the same credential,
  refuses an exchange that answers another route or another body, sends the
  act once and never again after a lost answer. Nothing is written to disk;
  the act session, the code and the step-up are never printed.
- The CLI no longer reads `RELAYHALL_PASSWORD` anywhere (design C9, ruling R8):
  not to log in automatically, not in `relayhall login`, not for a step-up.
  `relayhall login` (break-glass) asks at a terminal prompt only (`--password`
  goes with `--account` only), and `token.json` is written readable by its
  owner only (0600).
- Passwords on the CLI are typed at a hidden prompt on a terminal only (owner
  ruling E645): `login --account`, `approval approve|deny` and `holds
  release|enrol|leave` no longer take `--password`. Without a terminal they
  refuse with a clear message and send nothing. Under `--json` the hand-off
  verifier is never printed, the lost-answer path included (E644). `approvals`
  (hand-off) and `approval` (login session) stay side by side and name each
  other in their help (E646).
- `relayhall agent mint` keeps the bearer arm only: with an `rh_` Connector
  credential it mints under a containing Warrant or files a request a person
  approves; minting as yourself with a step-up (the session arm) is on the
  dashboard only, because its new key would go to the asking program
  (design N3). It takes no password.
- Planes (E537): every hand-off act is on the dashboard (the act itself and
  the confirmation page), the CLI and REST, with the same handler and
  authority; MCP carries none of them (stated omission: no hand-off route,
  act sessions refused, and deciding, grant mutation and trust mutation are
  off MCP by ratified rule). `cli/test_cli_handoff.py` holds a parity test per
  registry row; the live suite drives the CLI as a separate process through a
  full hand-off against the real routes and PostgreSQL.

### Knowledge: Request access can ask for the read grant on a knowledge source (owner ruling E622)

- A `grant.rows` read row on a knowledge source is no longer refused
  `ALREADY_HELD` for every Account. "Already held" for that row now asks what
  the knowledge set asks: whether a grant or an access-profile selector of the
  grantee covers the source (`AuthorizationRepository.selectorCoveredIds`, the
  condition `GET /knowledge-sources` asks; root covers every source), not the
  point read every Account has on every Service. An Account without the source
  files the request and it is pending; one that holds it by a grant, a selector
  or root is still refused `ALREADY_HELD`. An operator without a covering
  selector now files it too.
- Narrow by construction: only the `read` verb, only an exact row on a Service
  the knowledge-capability predicate admits. Every other resource type, verb
  and Service (one that is no knowledge source) keeps the point-read answer.
  Filing changes nothing; who decides, and how, is unchanged. No new name,
  route, scope, field or migration. One path is newly reachable through it: an
  operator (an administrator who is not root) can now file a knowledge-source
  read for herself and decide it under the existing change-request rules,
  including her own one-step-up self-approval, so she can confer that read
  through a change request while the direct `POST /grants` route stays
  root-only.
- Filing on a source outside the filer's set answers as it does for a source
  nobody holds and carries nothing about the source.
- Planes (E537): the dashboard dialog's door (`POST /approvals/requests`),
  REST (`POST /delegation/access-requests`), MCP `relayhall_access_request`
  and the CLI `relayhall access-request file --kind change --target-type
  grant.rows` all file it; the live suite `knowledgeSourcesUsableLive.test.ts`
  proves each door, the held cases, a non-knowledge Service and the
  concealment. The registration suite's operator filing now lands pending.

### CLI hand-off confirmation page and anti-framing headers (E560 CS-3)

- New dashboard page `/dashboard/cli-handoff/{id}`: the URL the CLI prints when
  it asks for a hand-off. Signed in with her own account (a stored login
  session; the break-glass sign-in is told to sign in properly), the person
  sees the act in plain words and by registry name, the request and route,
  the body digest the terminal also prints, the expiry, the requesting
  program as the board verified it (Connector, credential label, since when
  it may ask, source address, CLI version, and its machine label "as the
  program describes itself"), the pairing phrase to check against her
  terminal and "If you did not just ask for this in your own terminal, choose
  Deny". Then Deny, or Approve.
- What the act names is rendered as the dashboard renders it, read under her
  own session: an approval through the approvals drawer's own detail (mint,
  grant, credential, authority edit and change requests) with every field the
  program asks the decision to carry; a single grant revoke with its effect;
  a bulk revoke as the live dry-run list run in her browser session, every
  verdict and the id-set hash her step-up binds; a knowledge source
  registration with its endpoint and fingerprint and the dashboard's
  fingerprint confirmation (tick or type), which the approval carries; the
  shared-writer verbs; and the approvals read hand-off ("Allow reading", no
  step-up). The page FAILS CLOSED: an approval kind or change target it has no
  exact renderer for, a renderer it does not know, or a request missing its
  facts offers Deny only and says it is decided on the dashboard. Its kind and
  change-target lists are pinned to the board's registry by a test.
- Approve opens the step-up dialog with the hand-off arm policy (design
  section 4.5): an Account with single sign-on confirms through its Identity
  provider only (no password field, no "Use password instead"); any other
  Account types its own password, which goes to the hand-off approve route
  itself and never to `POST /auth/step-up`; a methods read that fails offers
  no proof. After approval the page returns to a loopback terminal only at
  the exact shape the board accepted (`http://127.0.0.1` or `[::1]`, a port,
  `/relayhall-cli/callback`, this hand-off), else it shows the one-time code
  with "Type this only into a terminal you are using yourself".
- My connections, Advanced: a "CLI hand-off requester" control for the
  credential shown. It says whether the credential may ask (and since when)
  and allows or stops it with the dashboard step-up bound to
  `(credential.cli_handoff_requester, credential)`. `GET
  /principals/me/connectors` now reports `cliHandoffRequesterAt` on each
  credential so the control shows the state it changes.
- `frontend/nginx.conf` (design section 9.2): the dashboard policy gains
  `frame-ancestors 'self'`, and every location that sends it, the nested
  asset location included, also sends `X-Frame-Options: SAMEORIGIN`. The
  confirmation page has its own `location ^~ /dashboard/cli-handoff/` with
  the same policy but `frame-ancestors 'none'`, `X-Frame-Options: DENY`,
  `Cache-Control: no-store` and nosniff. It serves the shell from that
  location (`try_files /index.html =404`): a fallback URI into
  `/dashboard/` would be an internal redirect, and the page would leave
  with the dashboard's SAMEORIGIN headers instead. Every install's served
  headers change.
- Proofs: `scripts/check-theme-boot-hash.py` now also holds the framing rules
  (13 new self-test fixtures), and `src/nginx-frame-headers.test.ts` asserts
  them on the real config with a mutant per rule. The page's route matches
  case-sensitively, so only the exact spelling nginx serves with DENY renders
  it (nginx prefix locations are case-sensitive; React Router is not by
  default).
- Planes (E537): the page is the dashboard half of the hand-off; the routes
  are REST (CS-2), the CLI verbs ship in CS-4. **MCP: stated omission**
  (design section 10). The requester flag is dashboard-only by design.

### Frontend unit-test files carry bounded time budgets, held by a census (9b761f09)

- Test only; no product change. Every frontend unit-test file that renders a
  whole page, lays out the map plane or runs axe sets a per-file
  `vi.setConfig({ testTimeout: 30_000 })` (never a global change), and
  `src/testTimeBudgetCensus.test.ts` holds the rule. The roles-writer wake
  test rings only from that writer's own event, the never-rung negatives wait
  for the event's positive marker, and the connector-holds and
  notification-hub drills say they need a fresh database.

### Repository map, core half: knowledge repository records, forge declarations and attachments (RM-1, owner ruling E538; migration 178)

- A **knowledge repository** is one registered git repository, owned by the
  knowledge Service that maps it: `serviceId`, `displayName`, `url`, `branch`
  (null: the forge default), `intervalHours` (1-168, default 24),
  `quietWindow` (UTC `HH:MM-HH:MM`), `credentialRef`, `enabled`,
  `registrant` (the Account; for a Connector or Agent its owning Account),
  `sourceResourceId` and `state` (`registered | active | disabled |
  unregistered`). A new record has no attachment and is not pulled; records per
  Service are capped at 200 by default (`RELAYHALL_KNOWLEDGE_REPOSITORY_LIMIT`,
  at most 1,000).
- **Forge declarations**, names and policy only, never a value: a forge host
  (`host`, `port`, `schemes`, `sshHostKey`, `allowPrivateAddress`,
  `requireCredential`) and a credential reference (`forge/<name>`, its host,
  `allowedUrlPrefixes`, `usableBy` Groups and the `audienceCeiling` of Groups
  and Projects). Declared and changed by an administrator login session with a
  step-up; a ceiling widening is its own audited change. A record's URL must be
  on a declared host; a credential is named only by a member of a Group in its
  `usableBy`, for a URL inside its prefixes; a host that requires a credential
  takes no credential-less record.
- **Two-authority attach** to a Group or a Project: the authority over the
  record (its registrant, or `knowledge-repositories:admin`) AND over the
  target (a Project's owner, `projects:admin` or a Project administrator; a live
  Group owner row, or an administrator login session), inside the credential's
  audience ceiling (never waived; enforced again by the store), and a Group
  must be relevant to the Service. A login session holding both attaches
  directly with a step-up; otherwise it is a `knowledge.repository_attach`
  change request decided on `/approvals` by a holder of the authority the
  requester lacks, never by its own filer unless it holds both; the ceiling,
  the Group's relevance and the record's lock are re-checked at decide. Detach
  is direct, by either authority.
- **Immutability**: `url`, `branch` and `credentialRef` are frozen once a
  record has an attachment or a pending attach request (`422
  REPOSITORY_LOCKED`), in the service and by a store trigger; the Service and
  the registrant never change; an unregistered record is terminal.
- **Unregister** (registrant or administrator; a login session with a step-up,
  or a `knowledge.repository_unregister` change request decided by the
  registrant or an administrator) removes the attachments, so the map leaves
  the snapshot. **Erase** (`knowledge.repository_erase`) is filed by the
  registrant or an administrator for an unregistered record only and decided
  by an administrator; approving it records the order `{requestId, sourceId,
  repositoryId}` for the operator on the Service's host. The core erases
  nothing.
- **Reads** (`knowledge-repositories:read`): only records whose map the caller
  reads (a member of an attached Group, or a read grantee of an attached
  Project's compartment on the same Service), the records it registered, or
  every record for an administrator; anything else answers `404
  REPOSITORY_NOT_FOUND`, exactly as an unknown id.
- **New scope object** `knowledge-repositories` (`read | write | admin`),
  mintable; `admin` never reaches the Agent layer.
- **Audit**: `knowledge.repository.register | update | attach.request |
  attach.decide | detach | unregister`, `knowledge.forge.host.declare |
  change`, `knowledge.forge.credential.declare | change`, each refused act as
  denied; `knowledge.repository.export` when a record's export status changes.
- **The lifecycle snapshot's repository section** (`repositories`,
  `forge_hosts`, `forge_credentials`, additive under schema_version 1 and
  absent when nothing is exported): built per record beside the existing
  checks; a record that fails is omitted with `omitted:<reason>` and the
  snapshot is still published; grantees pass the project-grant filter; its own
  grant cap (`LIFECYCLE_REPOSITORY_GRANT_CAP`, 20,000 by default) and byte
  budget (7 MiB), omitting the most recently attached records first. One
  shared fixture, `docs/contracts/knowledge-v2/lifecycle-repositories-v1.json`,
  is the contract with the knowledge Service's loader (RM-2).
- **Planes (E537)**: this slice ships REST/OpenAPI
  (`/knowledge-repositories`, and the three change-request targets on the
  universal doors, which MCP's `relayhall_access_request` and the session door
  already reach). The dashboard pages, the MCP repository tools and the
  `relayhall repository` CLI verbs, with the four-plane parity tests, are slice
  RM-5, as the design's slice table says. Refresh and rebuild-at-sha are not in
  this slice (they need the Service's build rows, RM-3). Deletes and
  declarations stay off MCP by design.
- Migration 178 goes to the owner by sha before merge (E454).

### Change requests: an administrator may approve her own requests (administrator self-approval, owner rulings E625–E627)

- A root or administrator session (roles admin and operator) on a stored login
  session (the dashboard session, or the CLI act session) now decides a change
  request whatever the self-approval cases (a)–(d): the request she, or her
  Connector or Agent, filed; a grant or writer-list entry for her; a credential
  of her own Connector; a warrant on her own Agent; a change that names her.
  One step-up, as before. The decision's `approval.approved` event and
  `approval.approve` audit row carry `selfApproved: true` and `selfCases` (the
  lifted cases); a decision that lifts nothing carries neither.
- Unchanged: bearers are refused `SESSION_ONLY`; Agents never approve; no scope
  or ceiling changes; the break-glass session gets no exemption; the standing
  arm (an operator still cannot decide a root-only target) and the executor's
  own refusals stay, so an administrator still never changes her own role
  (`SELF_ROLE_CHANGE_REFUSED`); ordinary Accounts, owner-tier deciders and
  managers keep every self-decision refusal. A knowledge-source item filed under
  her own Account still needs its fingerprint typed.
- Her own filings now read as a decider's item: the hub item and the point
  read's `decision` carry `selfCases`, and the queue list (`GET /approvals`) no
  longer cuts the record for her. The dashboard's decide form says "You, or
  your Connector/Agent, filed this: approving records a self-approval."
- Planes: deciding stays a signed-in act (dashboard and REST on a session, the
  CLI act session); MCP never decides. The MCP `relayhall_access_request`
  description now says that root or an administrator decides on the board even
  where she, or an Account above the principal, is named.

### Knowledge: "Request a new source" (KA-4 part C, owner rulings E622 and E629-E635; migration 177)

- A `knowledge.source_register` change with an empty change `{}` is a request
  for a new source: its text is the filing's mandatory reason (20-2,000
  characters, shown to the decider as untrusted data), and it is keyed by the
  sha256 of that reason after Unicode NFC and white-space folding, stored as
  `target_id` and as its one change object. The same words from the same
  Account answer `CHANGE_PENDING` with her own request; another Account's
  identical words file their own. Filing reads nothing about the registry. Any
  other bundle-less change (`{allowedNetworks}`, `{slug}`, `{fulfils}`) stays
  `INVALID_ACCESS_REQUEST`. The shared quota (5 pending, 20 a day) bounds it.
- Approving a request for a new source writes nothing: `422
  APPROVAL_WRITES_NOTHING`, with no fingerprint asked and the step-up unspent
  (a self-filed one answers the same code). Deny (with a reason) and withdraw
  work as for any request.
- A registration closes it: a bundle-carrying register change, or the direct
  act `POST /knowledge-source-registrations`, may carry `fulfils` (a request
  id; its shape is checked and nothing is read at filing). When the
  registration applies, in the same transaction and under a row lock, the
  request is closed as the new state `fulfilled` when it is a pending request
  for a new source inside its 7 days and the person registering is root or an
  administrator on a stored login session; its `applied_effect` records
  `fulfilledBy {approvalId, serviceId, tokenId, method}` (the registration's
  own step-up, never consumed twice), the ledger `approval.fulfilled` and the
  audit `approval.decide` with `decision: fulfilled`. Otherwise the
  registration still applies and records `fulfils {approvalId, closed: false,
  code}` (`APPROVAL_NOT_PENDING`, `PENDING_EXPIRED`, `TARGET_NOT_FOUND`,
  `DECIDER_SESSION_KIND`). `fulfils` is not a narrowing. No "Mark fulfilled"
  route (E633).
- The filer reads `fulfilled` and its time on every plane; never the decider,
  the real request or the step-up; the Service is named only when it is in her
  own `GET /knowledge-sources` set (E634).
- Migration 177 restates by name 098's `approvals_status_check` (adds
  `fulfilled`), 158's `approvals_lifecycle_stamps` (a fulfilled row is a decided
  register change with `applied_effect` and no `applied_at`),
  `enforce_approval_one_way` (`fulfilled` is terminal) and
  `approval_events_action_check` (adds `approval.fulfilled`). 098 and 158 are
  not reworded; the oracles that read them are repaired by name.
- Planes (E537): filing on all four (dashboard **Request a new source** on
  Sources I can use, MCP `relayhall_access_request` with `change: {}`, CLI
  `relayhall access-request file --kind change --target-type
  knowledge.source_register` with no bundle, REST/OpenAPI). Closing rides on
  registration only, a session or CLI hand-off act: never MCP or a bearer
  (deciding stays off them). The drawer shows a request for a new source with
  Deny, **Register this source** (Settings, Services, with the request
  prefilled) and its id to copy; no Approve and no fingerprint control. Status
  filters on every plane take `fulfilled`.

### Knowledge: "Sources I can use", with why and Request access (KA-4 part A, owner ruling E622)

- `GET /knowledge-sources` lists exactly the sources it listed before, and each
  now carries `usableBecause`: why the caller may use it, from the arm of the
  selector limb that admitted it (`root`, `administrator`, `grant` for an access
  grant, `selector` for an access profile rule) plus the caller's own
  knowledge compartment rows on that source (its Account's or a Group's; a
  Project the caller cannot read is not listed). Nothing is read about a source
  outside the set, so the route stays no oracle over the registry; a caller with
  no grant still gets an empty list. One decision, explained: the reasons come
  from `AuthorizationRepository.selectorCoverageBases`, the same condition
  `selectorCoveredIds` asks.
- Dashboard: for a person who is not an administrator the Sources tab is
  **Sources I can use**: each card says why, keeps its own-searches line
  (E574), and has **Request access**, which opens the existing Request-a-change
  dialog on that source's `knowledge.compartment`; with no source it offers the
  existing `grant.rows` read on a knowledge Service.
- MCP: `relayhall_knowledge_access_get` takes `source` as optional; without it
  it reads the same view (the list with why, and each source's own-searches
  status), detailed output `{sources, ownSearches}`. No new tool name (E110).
- CLI: `relayhall knowledge-access` without a source id prints the same view;
  `--json` prints the MCP tool's detailed body.
- Request access files the existing change kinds through the existing doors
  (`POST /approvals/requests`, `POST /delegation/access-requests`,
  `relayhall_access_request`); no new authority, target or migration.
- Known and not changed here: a `grant.rows` read row on a Service is refused
  `ALREADY_HELD` by the existing filing, because every Account already reads
  every Service row at the point; the knowledge set needs a grant or selector.
  Recorded as an open item (fixed later: see "Request access can ask for the
  read grant on a knowledge source" above).
- New suites: `knowledgeSourcesUsableLive.test.ts` (in `npm run
  test:knowledge-source-access`, full tier) and `knowledgeSourceUse.test.ts`.

### Knowledge-source management is prepared on every plane and approved by a person (KA-2, owner ruling E612)

- Registering a knowledge source and replacing a pinned source's endpoint
  certificate can now be PREPARED by anyone, an agent included, as a change
  request: target `knowledge.source_register` (`{bundle, allowedNetworks?,
  slug?}`, the installer's registration bundle; no `targetId`, one pending
  request per bundle fingerprint) and target `knowledge.source_certificate`
  (`{certificatePem, certificateSha256, expectedCurrentSha256}` on the Service).
  Filing changes nothing and reads no registry state; a fingerprint
  confirmation or a step-up in a filing is refused `FIELD_RESERVED`. A bundle
  is required in this slice.
- A person decides it on `/approvals`: root or an administrator, on a STORED
  dashboard session (the break-glass session is refused
  `DECIDER_SESSION_KIND`), with ONE step-up bound to `approval.decide` and a
  new approve input `fingerprintConfirmation {mode: checked | typed, value}`,
  checked against the stored request BEFORE the step-up is spent (absent or
  malformed `FINGERPRINT_CONFIRMATION_REQUIRED`, wrong `FINGERPRINT_MISMATCH`;
  the token stays usable). When the request was filed under the decider's own
  Account (by her or her agent) she may decide it, and the confirmation must
  be typed (`FINGERPRINT_CONFIRMATION_TYPED_REQUIRED`). The field on any other
  item, or on a deny, is `UNKNOWN_FIELD`.
- The decision runs the act's own code as the decider, in the decision's
  transaction, with the decision's step-up as its evidence: no second step-up
  is consumed. Registration is split into a core function
  (`applyKnowledgeSourceRegistration`, which re-checks the confirmation) and
  the direct path, which keeps its behaviour and burns its own step-up; the
  replacement calls D1-d's `applyEndpointCertificateReplacement`. The act's
  audit row names the approval and the consumed token. A refusal there rolls
  the decision back and the item stays pending; a register whose endpoint or
  fingerprint is taken meanwhile, or a replacement whose pin moved, lapses
  `TARGET_CHANGED`.
- The decider may narrow the allowed networks to a subset and rename the slug
  (the register target's one named edit); nothing else, and nothing on a
  certificate replacement.
- The approvals drawer renders both targets: what would be registered or
  replaced (endpoints, names, fingerprints, validity, the pinned-for-life
  note), the instruction to read the fingerprint from the host, and the
  confirmation control (typed only on her own Account's request). The hub item
  carries `fingerprintConfirmation {required, typedRequired}`.
- Migration 176 widens `approvals_target_type_check` with the two types,
  restating migration 158's constraint by name (158 is not reworded).
- Planes (E537): filing on MCP (`relayhall_access_request`, its description
  updated), REST (`/delegation/access-requests`), the session door
  (`/approvals/requests`) and the CLI (`relayhall access-request file --kind
  change --bundle-file` or `--certificate-file`). Deciding is the dashboard's
  (and its REST session route's): never over MCP or a bearer (stated omission,
  E549/E612). The CLI does not decide these items in this slice (stated
  omission): `relayhall approval approve` sends no confirmation and is refused
  `FINGERPRINT_CONFIRMATION_REQUIRED`, and the CLI hand-off has no renderer
  for them in v1 (`HANDOFF_KIND_NOT_RENDERABLE`; `fingerprintConfirmation` is
  a reserved field there, `HANDOFF_FIELD_RESERVED`).

### Fast-tier test budgets under a loaded runner (9b761f09)

- Test only; no product change. Under a loaded runner four frontend unit
  tests timed out at vitest's 5 s default and the CLI ring back-off test saw
  one connect attempt; none was stuck. The telemetry projection short-session
  block, the Access Manager mint and step-up flows and the two map retarget
  tests get a bounded 30 s budget each (no global `testTimeout` change); the
  telemetry poll test fakes only the interval timers, the mint test pastes
  the Task id, and the ring back-off is counted on the ring's own injected
  clock instead of a wall-clock window.

### The reference example plugin on the current plugin contract (bedf50cc slice 4)

- `docs/example-plugin` is now one `rh.plugin/1` plugin, `example-plugin`
  2.0.0, and replaces the legacy hello-world manifest. It keeps short notes
  per Account: every path but `/health` needs the core-signed
  `X-RelayHall-Assertion` (HS256, issuer, audience, expiry, its own key);
  notes are scoped by the assertion's Account, never by a body; adding one
  needs the `generate` capability; it reads each Account's effective host
  settings with the assertion alone. Node built-ins only.
- New live suite `pluginExampleLive.test.ts` (`npm run test:plugin-example`,
  full tier) proves the contract as written with a negative control per
  clause: no board credential (login session cookie, `rh_` bearer, a
  client-supplied assertion) reaches the plugin; another Account's and
  another plugin's requests are refused; the deployment view default never
  writes; a revoked credential, a withdrawn write scope and a withdrawn
  Account grant are refused on the next request; a disabled plugin (by an
  administrator or `enabled: false`) is refused; removing the plugin keeps
  the core's rows and the plugin's own data. `scripts/plugin-example-mutations.py`
  holds eighteen controls, each red at exactly its declared tests.
- Container hardening (an internal network, no published port, no database
  or board credentials, a read-only root filesystem, a non-root user, no
  capabilities) is written as installer guidance in the example's README and
  the plugin development guide. It is not a core promise: the core does not
  run plugin containers and is not a sandbox for hostile code.
- No new contract surface, route, scope or MCP tool. Planes: the example's
  reads and writes go through the existing REST host proxy and its dashboard
  frame; it adds no MCP tool (plugin routes are not on MCP) and no `relayhall`
  CLI verb, because it adds no core function.

### Action Center queue suite: a connector hold is read at its own point route

- Test only; no product change. The live Action Center queue suite (E467)
  checked every Decision on an administrator's list against
  `GET /approvals/{id}` and expected every one of them on a bearer's queue. A
  connector hold in force (E492 section 3.2) is a Decision with no approvals
  row behind it: its point route is `GET /connector-holds/{id}`, and a bearer
  credential never lists it. A hold an earlier full-tier step left in force
  turned the suite red on the shared job database. The suite now reads each
  Decision's point route from storage, files and releases its own hold (listed
  to an administrator's and the owning person's login session, never to a
  bearer), and its drill gains two controls, each red alone: a hold listed on
  a bearer's queue, and a hold listed to a session that does not open it.

### Knowledge: a pinned certificate for private sources, and the exporter's root act (D1-d, owner ruling E500)

- Registration bundle format `rh.knowledge-source.registration/2` carries
  `certificatePem`, the endpoint's certificate. The board recomputes its sha256
  and refuses unless it equals the fingerprint the administrator confirms; it
  must be exactly one certificate, name every endpoint's host and be current.
  In the same act the Service is pinned to that certificate for its whole life.
  Format /1 is unchanged and still dials the default trust store.
- A pinned Service's searches, reads and writes trust exactly its one
  certificate: no certificate authority (not the default store, not
  `NODE_EXTRA_CA_CERTS`), the host name still checked, the presented
  certificate's sha256 must match (a different certificate with the same name
  is refused, even one the pinned certificate signed), no connection reuse,
  and an expired pin refused before anything is dialed. An undotted compose
  service name is a valid endpoint. Every other Service is unchanged.
- "Replace endpoint certificate": `POST
  /knowledge-source-registrations/{id}/endpoint-certificate` and a form on the
  source's card on Settings > Services. Root or an administrator, signed in,
  with a single-use step-up bound to `knowledge.source.certificate_replace` and
  the new fingerprint; one audit row with the old and the new fingerprint; the
  Service revision is unchanged. It is built as a core function
  (`applyEndpointCertificateReplacement`, taking the confirmation, the
  expected current fingerprint and the step-up evidence) behind a direct
  wrapper that burns the step-up (owner ruling E612). Refusals are audited and named
  (`REGISTRATION_NOT_PINNED`, `REGISTRATION_CERTIFICATE_STALE`,
  `REGISTRATION_CERTIFICATE_UNCHANGED`, the
  certificate codes, `REGISTRATION_FINGERPRINT_TAKEN`).
- The registration state gains `trust` (mode, the pinned certificate's
  fingerprint and dates, and the replace act); the return bundle names the
  certificate the board trusts now. The CLI's `relayhall
  knowledge-source-registrations show|list` prints the trust line.
- Planes (E537): the reads are on the dashboard, REST and the CLI as before,
  and on MCP for an administrator credential (KA-1, below).
  Registration and certificate replacement are trust mutations: not on MCP and
  not on the CLI (stated omission, owner rulings E549 and E612: their CLI and
  agent-prepared forms are the later slices of the E597 amendment).
- `sudo ./setup.sh --with-knowledge-exporter --service <id>`: the core host's
  root act for a registered source. It reads PUID:PGID from the running backend,
  creates the `relayhall-lifecycle` volume (PUID:PGID 0700, generation seeded
  once for a new identity), generates the dedicated Ed25519 lifecycle key and
  writes the exporter configuration (root:PGID 0640, explicit selection by
  default), and writes `docker-compose.knowledge-exporter.yml` into
  `COMPOSE_FILE`. Only directories it creates are given root ownership; the
  volume is seeded last, so an earlier failure leaves a re-run open. A re-run
  changes nothing; a second Service is refused.
- The administration read (the Knowledge page's Sources tab) reports a pinned
  source's trust and pinned fingerprint, from the same Service-row read the
  registration routes use.
- Migration 175 adds `services.knowledge_endpoint_trust` (`default` or
  `pinned`, pinned for life by a trigger), `knowledge_endpoint_certificate_pem`
  and `knowledge_endpoint_certificate_sha256`. Every existing Service stays
  `default`. Replay-safe.
- The D7(a) drill is rewritten: the test trust seam is still unreachable from
  production (a census of every shipped file), and the pinned path accepts
  exactly one certificate, each control with a mutant that fails alone.

### Knowledge-source administration reads follow the person (KA-1, owner ruling E612)

- An administrator now reads the knowledge-source administration views on
  every plane with a credential that is hers, not only on a dashboard session:
  her Account's own `rh_` credential, her appointed Main Connector, or a
  Connector holding `services:admin`. The rule (`administratorBearerOf`) is
  evaluated live on every request from the stored chain: the Account must be
  active, parentless, human, with the role `admin`, `operator` or
  `orchestrator` (the set administrator sessions use), and the credential must
  hold `services:read`. An Agent is never one, whatever its credential holds; a
  demoted Account, a withdrawn Main appointment and an administrator's other
  Connectors are not either.
- It covers the four administrator reads (`GET /knowledge-source-administration`
  and the three registration reads) and the administrator arms of
  `GET /knowledge-source-status/{id}` (the estate), `GET /knowledge-source-access/{id}`
  (the administrator view) and `GET /knowledge-source-statistics` (the estate).
  Every other bearer keeps the view it had and is refused the four reads by the
  act's own code, unchanged (`KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION`,
  `KNOWLEDGE_SOURCE_REGISTER_REQUIRES_SESSION`), with a message that says who may
  read them.
- The three registration reads now carry the `services:read` route ceiling
  (they were `authenticated` with the gate in the handler); registering a
  source stays a login-session act with a step-up, never performed by a
  credential.
- MCP: five new read-only tools on the bootstrap-gated work plane, under
  `services:read`: `relayhall_knowledge_source_administration_list`,
  `relayhall_knowledge_source_registration_list`,
  `relayhall_knowledge_source_registration_get`,
  `relayhall_knowledge_source_return_bundle_get` and
  `relayhall_knowledge_source_status_get`. The descriptions of
  `relayhall_knowledge_access_get` and `relayhall_knowledge_statistics_get` now
  say an administrator credential reads the administrator view and the estate.
- CLI: the commands carry the ratified names: `relayhall knowledge-sources admin`
  (was `knowledge-administration`), `relayhall knowledge-source-registrations
  list|show|return-bundle` (was `knowledge-registration list|get|return-bundle`)
  and `relayhall knowledge-status <id>`; each reads with a login or with an
  administrator credential in `RELAYHALL_TOKEN`.
- Stated omission (K-C10): administrator credentials READ only. Registering a
  source, replacing its endpoint certificate and changing its settings are not
  on MCP or the CLI token; they stay dashboard and REST login-session acts.
  The dashboard is unchanged: it already reads with the session.

### CLI step-up hand-off routes and the act session (E560 CS-2)

- New `/auth/cli-handoffs` routes: start (an enabled requester Connector
  credential asks), the confirmation page model read under the approver,
  approve and deny (her stored login session, exact `Origin`, JSON, a fresh
  step-up: the Identity-provider arm where the Account has one, otherwise her
  own password checked by the route, never the deployment password), exchange
  (same credential, code and PKCE verifier) and status. A closed act registry
  carries approval approve/deny, grant revoke (single and bulk), knowledge
  source registration, the shared-writer verbs and the approvals read
  hand-off; nothing else.
- The act session (`Authorization: Bearer rhca_…`) authenticates exactly one
  request (method, server-normalized route and the RFC 8785 hash of the final
  stored body) within 120 seconds, once, as the approver on her live session;
  anywhere else it answers like an unauthenticated call. `cli_session` joins
  the login-session classification (both kinds), never the bearer one, and
  maps to the requester's kind for `via`, never `session`.
- A step-up bound to a hand-off is spendable only inside its own act session,
  and an act session spends no other step-up.
- Audit: lifecycle rows `auth.cli_handoff.start|approve|deny|close|exchange|use|refused`
  and `credential.cli_handoff_requester.set|clear`; the act's own row carries
  `auth_method = cli_session`, `transport = cli`, the hand-off id and the
  requester. Ids only, never a code, token, verifier or password. Every
  other audit row now records its ingress in `transport`, set in one place:
  `api` for a REST request, `mcp` for the MCP endpoint and its in-process
  ingress; `system` actors and writers outside a request stay NULL.
- `POST /credentials/{id}/cli-handoff-requester`: the owning Account enables
  one of its own Connector credentials as a requester, with a step-up.
- Throttles: start 10 per minute per credential and per source, 5 pending per
  Account and 200 in all; the page, approve, deny and the requester flag under
  the login throttle per source and per Account; exchange and status failures
  5 per 10 minutes per source, then the login backoff (a failure never ends a
  hand-off).
- A sweeper closes expired hand-offs, purges bodies 10 minutes after close and
  after 24 hours deletes a hand-off's spent step-up rows before the hand-off.
- A requester Connector under a connector hold is refused at start and at
  exchange with the hold gate's `423 USAGE_HOLD` body (Budgets design 3.1,
  C2): the hand-off routes sit on the public `/auth` mount, where the gate
  does not run, so they read the same holds themselves. Status stays open; a
  failed hold read passes, as at the gate (C3). The refusal is audited as
  `auth.cli_handoff.refused` with `USAGE_HOLD`.
- Planes (E537): REST and the dashboard's own routes now; the dashboard page
  ships in CS-3 and the CLI verbs in CS-4. **MCP: stated omission** (design
  section 10): no hand-off tool, and an `rhca_` act session is refused at the
  MCP endpoint. The requester flag is dashboard-only by design.

### CLI step-up foundations: step-up throttle, mint audit, hand-off origin and schema (E560 CS-0, CS-1)

- `POST /auth/step-up` (both arms) and `POST /auth/step-up/collect` are now
  throttled like the login doors, per source and per Account, before any
  password compare or collection: `429 STEP_UP_THROTTLED` with `Retry-After`.
  The source bucket is the one the login doors use; a step-up success clears
  only the Account's count, never the source's. Of the collection answers only
  `404 STEP_UP_REQUEST_UNKNOWN` counts as a failure. Reading recorded:
  `AccountPasswordService` has no lockout of its own, so this per-Account
  throttle is the only per-Account limit on password guesses at step-up.
- The password arm of `POST /auth/step-up` now writes the
  `auth.step_up.mint` audit event the Identity-provider arm already wrote
  (method, action, target id and token row id; never the token or the
  password).
- A helper for the coming CLI hand-off approve and deny routes takes the one
  accepted `Origin` from `RELAYHALL_PUBLIC_APP_URL` (else one exact
  `CORS_ORIGIN`) and refuses by name: `HANDOFF_ORIGIN_MISMATCH`,
  `HANDOFF_JSON_REQUIRED`, `HANDOFF_ORIGIN_UNCONFIGURED` (fail closed). The
  server logs one boot line naming that origin, or the variable to set. No
  route uses it yet.
- Migration 174 (`174_cli_handoffs.sql`): the `cli_handoffs` table,
  `step_up_tokens.handoff_id`, the requester flag
  `principal_credentials.cli_handoff_requester_at`, and on `audit_events` the
  `cli_session` authentication method plus nullable `transport`,
  `handoff_id` and `requested_by_principal_id`. Schema only: nothing writes
  these until the hand-off routes ship (CS-2). Existing rows read NULL.
- Planes (E537): the throttle and the audit row apply to the step-up routes,
  which only a login session reaches (the dashboard; the CLI's own step-up
  calls the same routes). MCP has no step-up route by design (AZ-18). The
  hand-off itself reaches the CLI, REST and the dashboard in CS-2 to CS-4;
  MCP stays without it (a stated omission of the design).

### Connector holds: the holds list on MCP (F15, owner ruling E603)

- New read-only MCP tool `relayhall_usage_hold_list` (introspection plane,
  `services:read`): one in-process `GET /connector-holds` with the route's own
  filters (`state` open | all, `connectorId`) and no other argument, so it
  lists exactly what REST lists to the same credential: a Connector or its
  Agent the holds on that Connector, an Account's own credential the holds on
  its connectors, any other caller none. Detailed output is the REST envelope;
  a refusal is the route's own (403 without `services:read`, 400
  `CONNECTOR_HOLD_FILTER_INVALID`). It sets, clears and releases nothing.
- Planes (E537): REST/OpenAPI (`GET /connector-holds`), the CLI (`relayhall
  holds list`) and now MCP list the same holds, byte for byte, to the same
  credential. The dashboard plane is the Action Center's hold items, which
  show only the holds IN FORCE: a hold past its expiry that no one has closed
  yet is still listed under `state=open` by REST, the CLI and MCP, but not on
  the dashboard. The live parity test pins exactly that: the bearer planes are
  equal, and the dashboard set is their in-force subset.
- Stated omissions: setting, clearing and releasing a hold are not on MCP
  (E553, unchanged), and the hold Connector's holder and Account reads stay
  off MCP (Budgets design 3.3, unchanged). The model-facing digest pin in
  `c4McpPostureGate` covers the tool's description but not the property
  descriptions inside its `inputSchema` (`state`, `connectorId`); those were
  reviewed by hand, and `c4McpSurface` pins only the property list.

### Knowledge: a note's neighbourhood, its links and backlinks (notes design v1.2 section 6, slice D-3)

- `GET /knowledge-contents/neighbourhood?handle=…&depth=1|2&after=…` lists the
  notes a note links to and the notes that link to it, to depth 1 or 2, one
  page of at most 24, each as a sealed handle, with the note's Report and Task
  links (id and cited revision). It rides the `/knowledge-contents` mount and
  its `knowledge-contents:read` rule.
- The order is the get's: the handle is unsealed, the full arm set and the
  pinned compartment check run, and only then is the read relayed, under a
  fresh caller assertion, to a source whose current descriptor declares
  `knowledgeSource.notes = {protocol_version: 1, neighbourhood: true}` (a new,
  strict descriptor block; any other source answers `not_supported` and is
  never dialled). The source walks only the notes the caller may read, so a
  note the caller cannot read is never listed, counted or passed through.
- No disclosure at the core: every note leaves sealed, the page cursor is a
  sealed token bound to its start handle, a Report or Task link the caller
  cannot read is dropped with no marker, and an unreadable start note, an
  absent one and a source refusal give one answer (`refused`). The source's
  answer is checked field by field before anything is sealed.
- Planes (E537). REST and OpenAPI: the route above. CLI: `relayhall knowledge
  neighbours HANDLE [--depth 2] [--after CURSOR]`, one GET of the route,
  printed unchanged. MCP: `relayhall_knowledge_note_links`, the name the
  ratified notes design gives the read (its section 4.1, section 6 and D-3 row,
  E498), one GET of the route under `knowledge-contents:read`; its answer is the
  REST body inside the untrusted-data fence, and its refusals are the route's.
  The MCP surface and the model-facing text digest move for this one tool.
  Dashboard: the Notes tab is slice D-5, which reads this route.
- No migration in the core. The source half (RelayBrain) needs its own owner
  ruling for its read functions before a production source can answer.

### Connector holds: the hold Connector, holds:write and the reads a budget plugin needs (F15 H2, owner ruling E492)

- New scope `holds:write` (the Budgets design's vocabulary amendment, ratified
  with it). A credential that carries it carries no other scope
  (`HOLDS_WRITE_EXCLUSIVE`), it never reaches an Agent (`AGENT_EXCLUDED_SCOPE`)
  and it is required by exactly one route family, the hold Connector's reads.
- Enrolling in Budgets: an Account's own login session with a step-up
  (`POST /connector-holds/enrolment`) creates that Account's hold Connector and
  its one credential, exactly `holds:write`, pinned to REST, the secret shown
  once for the budget plugin's own secret store; a viewer session never enrols.
  Leaving (`POST /connector-holds/enrolment/leave`, with a step-up) revokes it
  and closes the holds it opened (`budget-removed`). One live enrolment per
  Account; `GET /connector-holds/enrolment` reads it. Migration 173 adds
  `connector_hold_enrolments` and the quota observation history; it is
  replay-safe and changes no existing table.
- The hold Connector sets holds (holder kind plugin) and clears its own
  (`reset` or `budget-removed`) through `batch-set` and `batch-clear`, on its
  own Account's connectors only; any other bearer is still refused
  `SESSION_ONLY`. It never releases: a person does. The hold Connector itself
  is exempt from holds (`CONNECTOR_HOLD_EXEMPT`), so it may never carry work:
  its credentials carry exactly `holds:write` and no Agent is issued under it
  (`HOLD_CONNECTOR_SCOPES_FIXED`). It is kept out of My connections.
- The reads (design 3.3), narrowed to one Account: quota observations (every
  window of an accepted reported snapshot is now kept, 40 days by default,
  `RELAYHALL_USAGE_QUOTA_RETENTION_DAYS`), per-connector hourly usage rollups
  from stored telemetry (tokens by kind, requests, cost per currency), release
  windows, the Account's connectors and one batched read per evaluator pass,
  at `GET /connector-holds/holder/*` for the hold Connector (`holds:write`) and
  `GET /connector-holds/account/*` for the Account's own session
  (`services:read`). A foreign connector id selects nothing.
- The quota window shape gains an optional `durationMinutes`. The connector
  collector sends it for Codex windows only, from the length the source
  reports, so a reader selects a Codex weekly window by duration instead of by
  label or slot. Claude Code windows carry no `durationMinutes` (the source
  reports no length).
- An administrator's rotation of the hold Connector's credential
  (`POST /credentials/{id}/rotate`) is an exact copy: it keeps exactly
  `holds:write` and the `api` pin. Any edit or issuance that would put another
  scope on it is refused (`HOLD_CONNECTOR_SCOPES_FIXED`, `HOLDS_WRITE_EXCLUSIVE`).
- A hold Connector whose Account is demoted below a write role (to a viewer)
  holds and reads nothing more: its chain no longer reaches `holds:write`.
- Planes (E537): REST/OpenAPI (every route), CLI (`relayhall holds enrol |
  leave | enrolment | observations | rollups | windows | readings`), dashboard
  (My connections: the Budgets enrolment card with Enrol and Leave; the
  dashboard plane for the reads is the Budgets plugin's own pages, design
  section 7, slices P1/P2). Stated omission: none of this is on MCP. The
  design's audiences for the reads (section 3.3) are the Account's hold
  Connector and the Account's own login session, and Accounts hold no bearer
  credentials (A17.1), so no principal that can call MCP is an audience; no MCP
  tool reaches the hold Connector family, whatever transport an administrator
  may loosen its credential to (it is issued pinned to REST). Enrolment and
  leaving are credential mutation, which is absent from MCP.

### Change requests end on time, and the requester is told (universal change requests T2 S6, owner ruling E325)

- A change request's authority now ends when it should (design section 7.4).
  Every 60 seconds the server reverts each approved change whose approved
  expiry has passed, removing only what the decision added: the grant rows of
  a `grant.rows` change (deleted with an automatic `grant.revoke` by `system`,
  or handed over to an assignment that links them), the compartment rows of a
  `knowledge.compartment` change, and the writer row of a
  `knowledge.shared_writer` change. The request stays approved, is stamped
  reverted once, and records `approval.reverted`. Two sweeps at once revert a
  request once.
- The same sweep deletes every expired grant row a request made, of any
  request kind, with a `system` `grant.revoke` naming the request and the
  expiry. A row no request made, or one that has not expired, is never
  touched.
- A `grant.rows` change filed for a task or phase is revoked when that task or
  phase is completed, archived or deleted, in the same act; a collected
  `credential.issue` filed for it has its credential revoked, and an approved
  one not yet collected lapses. Reopening restores nothing.
- When a change is approved or denied, the requester's own Account (for a
  Connector or Agent, the Account above it) is sent `approval.decided` on its
  own enabled webhook endpoint, with the approval id, the target type, the
  outcome and the board link; never who decided, and never to anybody else.
- The CLI signs in as a named Account: `relayhall login --account <handle>`
  (on `POST /auth/session`; the session cookie is kept for the board that
  issued it, readable by its owner only) and `relayhall logout`. With it,
  `relayhall access request preview|file|status|withdraw` files on the session
  door and `relayhall approval list|show|approve|deny` decides with the
  password step-up. An explicit `--token` or `RELAYHALL_TOKEN` still takes
  precedence, and an `rh_` credential is refused before anything is sent for a
  login-session act, so signing in never widens a configured credential.
- Planes: the revert, the deletion and the terminal act are server acts; their
  result reads the same on the dashboard (the request drawer's "undone at the
  end of its approved lifetime"), REST, MCP (`status`) and the CLI. Deciding
  stays off MCP by design (section 9.1), and the named-Account login is a CLI
  verb (the dashboard has its own sign-in; MCP admits bearer credentials only).
- The lifetime choice of design section 5.4, as the earlier change-request
  release promised with this sweep: a filing names how long the change lasts
  (keep, until a task ends, or until a date) on the dashboard, REST, MCP (the
  `lifetime` field of `relayhall_access_request`) and the CLI, checked against
  its target (a row that expires lasts until its date or also until a task
  ends; a role may be kept, or held for a higher role until a date or a task;
  everything else is kept). The decide form preselects the filed choice and
  the decider may choose a shorter one, never a longer one.
- A role held "until a date" or "until the task ends" goes back to the
  previous role at its end, but only while the approved role is still held; a
  role someone changed since is left alone and the reason is recorded. Any
  change decided "until the task ends" is reverted at that task's terminal.
- The decision notice is never dropped by the endpoint's 60-second interval
  floor.

### Connector holds: the core hold switch per connector (F15 H1, owner rulings E492, E553)

- The core now keeps a hold switch per connector, the enforcement half of the
  ratified Budgets design (section 3): a budget plugin decides when a
  connector is ahead of plan, the core holds it. The core never computes a
  budget. A hold is opened by a holder (a person in a login session now; the
  per-Account hold Connector a budget plugin uses arrives with the next slice),
  with a short reason code and text, an optional expiry and an agents-only
  option. Migration 171 adds `connector_holds`, the release windows and the
  hold events; it is replay-safe and changes no existing table.
- While a hold is in force, the held Connector and every Agent under it are
  refused `423 USAGE_HOLD` for starting or advancing work, over REST and MCP
  alike: claims, creates, `GET /tasks/next`, the verify act, and Agent mints
  and collects (the act that starts an unattended run). Reads, the session
  bootstrap, lease heartbeats and releases, stream entries, notes, Reports,
  references, parking a Task, finishing and telemetry stay allowed. An
  agents-only hold leaves the Connector's own token working but still refuses
  its Agents and its mints. Login sessions, an Account's own bearer and API
  keys are never held. A failed hold read lets the request pass (fail open).
  The refusal names no other object, so a concealed not-found stays concealed.
- A person lifts a hold with `POST /connector-holds/{id}/release` (signed in,
  with a step-up bound to the hold): the connector's own Account for a hold a
  plugin or the Account opened, an administrator for any hold. The release
  writes a release window with the extra granted and its end (at most 7 days);
  inside it, the same holder setting the same connector again is refused
  `HOLD_RELEASED_UNTIL` unless it states a new crossing. A person never clears
  a hold; a holder clears only its own, with reason `reset` or
  `budget-removed`.
- Visibility: a hold in force is an Action Center item (kind "Connector hold")
  for the connector's Account and administrators, with a Release form; every
  set, clear, release and expiry is a Timeline row ("Connector hold") for the
  same readers; `GET /connector-holds`, `GET /connector-holds/{id}` and
  `GET /connector-holds/self` read the holds with their audience.
- A viewer session never sets a hold (its role reaches only `:read`;
  `CONNECTOR_HOLD_READ_ONLY_ROLE`). A Connector or Agent reading its own holds
  sees the holder's kind and the times, never the principal ids of who held,
  closed or released it; the connector's Account and administrators see them.
- Planes (E537): dashboard (My connections, Hold; the Action Center item with
  Release; Timeline rows),
  REST/OpenAPI (every route), CLI (`relayhall holds self | list | get | set |
  release`, with REST's authority, owner ruling E553), MCP
  (`relayhall_usage_hold_get`, the own-hold read only). Stated omissions:
  setting, clearing and releasing a hold are not on MCP, so an agent can never
  lift its own hold (E553); clearing has no plane for people (a person
  releases instead), and the plugin holder's clear arrives with the next slice.
### Knowledge: the Sources tab reads and the registration reads on MCP and the CLI (owner rulings E548, E549)

- The Sources tab's per-source line (`GET /knowledge-source-status/{id}`) now
  answers an `rh_` bearer as well as a login session. A bearer never reads the
  estate, a root bearer and an administrator's Connector included: it reads only
  its OWN principal's searches and reads of the source, never its Account's or
  a parent's, and only for a source of its own `GET /knowledge-sources` set that
  it may read (that route's ceiling) and that its own authority reads at
  `GET /services/{id}`. Every other source, an unknown id and a malformed id are
  the same 404. A bearer whose chain does not resolve is refused
  `PRINCIPAL_REQUIRED`; the legacy API key is still refused.
- The status read and the administrator source list now have a real route
  ceiling, `services:read`, on every plane (they were `authenticated` with the
  whole gate in the handler). Every person's role holds it.
- MCP: `relayhall_knowledge_statistics_get` takes an optional `source` and then
  reads that source's status line; detailed output is the REST envelope. No new
  tool name.
- CLI: `relayhall knowledge-status SOURCE`, `relayhall knowledge-administration`
  and `relayhall knowledge-registration list|get|return-bundle`, each one GET of
  the route the dashboard reads, refusals passed through by name.
- Planes. Dashboard and REST unchanged in what they show. The administrator
  source list and the three registration reads are on the CLI after `relayhall
  login` (an `rh_` token there is refused by name) and are **not on MCP yet**:
  these are administrator login-session reads, MCP admits only bearer
  credentials, and the MCP form waits on an owner decision. Registering a
  knowledge source and replacing its endpoint certificate stay off MCP (trust
  mutation, E549) and off the CLI until its signed-in step-up path exists.

### Authorization: a point check no longer compiles JIT code on a large board (card 9b761f09)

- Every point decision (may this caller read, write or verify this Task, and
  the same for every other object type) filtered its candidate ids as
  `id::text = ANY(...)`, which no index serves. PostgreSQL therefore costed the
  whole authorization predicate once per row of the table, and since the
  verification modes (E462 S4b) added the correlated `verifier-agent` arm and
  its recursive chain guard G(Task), the estimate for an Agent's check reached
  millions on a production-sized board, far past PostgreSQL's default
  `jit_above_cost` (100000). Each check then spent seconds compiling JIT code
  for a millisecond of work, and it grew with the board. A database that sets
  `jit = off` was not affected; a default PostgreSQL (a fresh or public
  install, CI) was.
- The candidate ids are now compared as uuids, through the primary key. Only
  the canonical lowercase spelling of a uuid ever matched the old text
  comparison, so only those spellings are kept: the same rows match, and a
  malformed id still matches nothing.
- The `verifier-agent` arm is now decided once per statement instead of once
  per Task row. It can only ever admit the acting Agent's own bound Task, so it
  reads as "this Task is the Agent's bound Task, and the unchanged eligibility
  rule holds there". `verifierAgentEligibleSql` itself is unchanged.
- One edge differs, and it only matters for a caller that was already wrong: a
  point decision asked about an object type that has no authorization shape
  (a plugin or a surface) with ONLY malformed ids used to throw, and now
  decides nothing, because the malformed ids are dropped before the type is
  looked up. A caller that reached that edge answered 500 and now answers
  not-found or an empty result. Decisions for well-formed ids and for every
  supported type are unchanged: no allow or deny changes there.
- Measured on a seeded board of 3403 Tasks and 605
  principals, an Agent's point read estimate falls from about 6,660,000 to
  about 3,600 (about 3.4 s of JIT per check before, none after), and doubling
  the Tasks leaves it flat. The chain guard's recursive walk is still costed
  against the principals table, so an Agent's estimate grows by about 3.7 per
  principal; it would reach the default threshold at roughly 25,000
  principals. A new live suite pins this
  (`npm run test:authorization-planner-cost`, full tier).
- Planes: no plane changes. The same predicate serves the dashboard, MCP, the
  CLI and REST, so every plane gets the faster check.

### Knowledge: the Search tab is one compact block (owner ruling E583)

- The Knowledge page's Search tab no longer spreads its filters over four
  checkbox blocks. It is one search row (the box with a search icon, and the
  Search button on the same line), one line of filter chips, and one muted line
  saying where the query goes. This is a layout change only: the query, every
  filter, every default (all sources, all categories, code + docs + data,
  archive off, remembered per Account in this browser), the routing and the
  authorization are exactly what they were, and each filter sends the same
  request parameters as before.
- The chips: "Sources: all", "Kinds: code, docs, data" and "Categories: all"
  each open a small checkbox popover and read the current selection;
  "Include archive" (the old Scope block) is a toggle chip. Request a change
  for a Project's notes moved into the Sources popover, with the same action.
  The routing sentence became "Searching <sources>" with an info tip that
  carries the identity-filter sentence. The intro is one line. Source status
  is collapsed until you open it; its content is unchanged.
- Keyboard and screen readers: a chip opens with Enter or Space and moves focus
  into its popover; Escape closes it and returns focus to the chip; the popover
  is a labelled dialog; the toggle chip is a pressed button; Source status is a
  disclosure button. The chips are the control-kit buttons and the Tasks board
  filter look; no new colour, font or visual language.
- Planes: dashboard only. There is no API, MCP or CLI change, so the four-plane
  rule is untouched (the same search is reachable on every plane as before).

### Knowledge: the Sources tab's "your searches" line counts your own Connectors and Agents too

- On the Knowledge page's Sources tab, each source's reachability line for a
  signed-in person now counts the searches and reads made by the Account itself
  AND by its own Connectors and Agents (owner ruling E574), exactly as the status
  panel's recorded figures do. It says so: "Your searches and reads of this
  source, and those of your own Connectors and Agents, last 7 days." The board
  reads that set from its own stored principal chain, never from the request,
  and never reaches a principal under another Account. A session that resolved to
  a Connector or an Agent counts only that principal's own rows. The
  administrator estate view is unchanged. `GET /knowledge-source-status/{id}`
  keeps its answer shape (`audience: "own"`); no migration.
- Both reads now take the set from ONE shared walk, so any later rule about it
  changes both at once. Two rules apply to it:
  - A disabled, revoked or terminated Connector's or Agent's PAST searches stay
    in its Account's view (owner ruling E575: history, not access).
  - Only principals of kind Connector or Agent count as the Account's own (owner
    ruling E577, a rule by principal kind only). **This changes the status
    panel's recorded figures** for an Account that has any other kind of
    principal under it (for example a person's row kept from before the
    delegation model): those rows, and anything under them, are no longer
    counted in the Account's view. Each such principal still sees its own.
- Planes: the dashboard and the session `relayhall login` opens (REST) read the
  line alike, and a plane-parity suite pins it. The read stays a login-session
  read: an rh_ credential (MCP, the CLI with `RELAYHALL_TOKEN`) is still refused
  `KNOWLEDGE_SOURCE_STATUS_REQUIRES_SESSION` before anything is read, and no MCP
  tool or CLI verb carries it yet (a stated omission: its MCP and CLI form is its
  own slice under owner ruling E548). The live suites of both reads, their
  mutation drills (new controls for the shared walk, its principal kinds, its
  history and the parentless-Account test) and the frontend test cover it.

### Knowledge: "your searches" counts your own Connectors and Agents too

- For a signed-in person, the recorded figures of the Knowledge status panel ("Last
  7 days, as recorded by the core") now count the searches and reads made by the
  Account itself AND by its own Connectors and Agents (owner ruling E563). The
  board reads that set from its own stored principal chain, never from the
  request: the Account, the Connectors and Agents it parents, and the Agents of
  those Connectors; never a principal under another Account. The panel says so
  ("Your own searches and reads, and those of your own Connectors and Agents.").
- A Connector or an Agent reading its own figures (an rh_ credential, over REST,
  MCP or the CLI with RELAYHALL_TOKEN) still sees only its own rows, never its
  Account's, its parent's or a sibling's. The administrator estate view is
  unchanged, and no credential ever reads it. The source list keeps the
  knowledge-contents:read ceiling.
- All four planes answer alike: the dashboard and `relayhall knowledge-statistics`
  in the session `relayhall login` opens read the Account view;
  `relayhall_knowledge_statistics_get` takes only rh_ credentials, so on MCP the
  answer stays the credential's own rows (a stated omission: MCP carries no
  Account session). GET /knowledge-source-statistics keeps its answer shape
  (`audience: "own"`); no migration. The plane-parity suite, the live suite and
  the mutation drill cover the new arm, with controls that drop the subtree,
  widen it to another Account, cut its depth and start it below an Account.

### Knowledge: the status panel shows the core's own record of the last seven days

- The Knowledge page's **Source status** panel gains **Last 7 days, as recorded by
  the core**, opened with **Show recorded figures**: the queries per day for the
  seven UTC days ending today, and for each source how often it answered (the share
  of requests it reached against those that failed), with refusals of the caller
  counted apart and never as failures. A source nobody asked says "Not asked in 7
  days", never 0%. An administrator signed in to the dashboard sees every caller's
  searches; everyone else sees only their own. Nothing is read until the section is
  opened, so the rest of the panel still makes no request of its own.
- `GET /knowledge-source-statistics` is the new read behind it, under
  services:read, aggregates only (no query text, audit reference, caller,
  credential, compartment, result count or time finer than a day). Root and
  administrator login sessions read the estate; every other session reads its own
  Account's rows, and every rh_ credential only the rows of its own principal, over
  the sources of its own knowledge-source list. A credential never reads the estate,
  an administrator's Connector or Agent and a root credential included (a stated
  omission: the estate is a signed-in view only). The source list of a non-estate
  caller is given only when it passes GET /knowledge-sources' own ceiling
  (knowledge-contents:read): a credential holding services:read without it gets
  its own queries per day and no source. An Agent counts only its own searches,
  never its parent Connector's, and a row dated in the future is counted nowhere.
- `relayhall knowledge-statistics` reads the same figures from the command line, in
  the session `relayhall login` opens or with an rh_ token, and the board decides
  the audience. Agents read it through the MCP tool `relayhall_knowledge_statistics_get`
  (its name is provisional, for the owner to confirm), with the same audience: a
  credential reads its own principal's figures only. A plane-parity suite proves the
  dashboard, the CLI, REST and MCP answer alike. A fast suite, a live suite over stored audit rows of several
  Accounts and Connectors, and a mutation drill with one control per guard prove
  it; the full tier runs the live suite and the drill.

### Knowledge: an Access tab shows who may use each source

- The Knowledge page gains an **Access** tab, for administrators and for people who
  own a Project. Per knowledge source it shows the Projects exported to it, each
  Project's compartment grants (who, read or write, who added it, the expiry, the
  approval), the shared-area writers and, for administrators, whether each grant is
  actually delivered to the source and why not, the account selection and the
  personal-consent count. A Project owner sees only their own Projects, "added by a
  person" rather than a name, and no consent count or account selection. The export
  snapshot is shown with its time, marked stale after 60 seconds, and "no live
  export" when the core does not export the source. Request a change on an exported
  Project opens the source's compartment request; the tab itself writes nothing.
- The shared-area writer panel moved here from the Access manager, which now links to
  the tab. Its gate, step-up and audit are unchanged.
- `relayhall knowledge-access <source-id>` reads the same view from the command line,
  in the session `relayhall login` opens or with an rh_ token; the board decides the
  viewer and conceals what the dashboard conceals. Agents read it through the MCP tool
  `relayhall_knowledge_access_get` (owner ruling E548). An rh_ credential (MCP, or the
  CLI with RELAYHALL_TOKEN) gets at most the owner view, through its own scopes and
  objects; the administrator view is a signed-in session view only and is not served
  to a credential (a stated omission). A plane-parity suite proves the planes answer
  alike, allowed and concealed.
- `GET /knowledge-source-access/{id}` is a new read under services:read (a login session,
  or an rh_ bearer with at most the owner view): root and administrator sessions read every row; a Project owner, on the
  change-request owner tier exactly, reads its own Projects' rows with limited fields;
  anyone else gets empty rows. The board source, a hidden source, an unknown id and a
  malformed id answer one 404. A fast suite, a live suite over stored ownership, Group
  steward, grant and writer rows, and a mutation drill (one control per guard) prove
  it; the full tier runs the live suite and the drill.

### Group owners and managers can share what they hold with their own Group (AUTHZ amendment AZ-A8)

- New `POST /groups/{id}/grants`: a live owner or manager of a Group, signed
  in, shares one project, skill or service it already holds with that Group,
  as `read`, `write`, `use` or `invoke`. The grantee is always the Group in the
  path; `admin`, the type-wide wildcard and every other resource type are
  refused, and a manager stays inside the write set. The steward must hold the
  verb on the object through a live grant or a published Access-profile rule,
  checked at the write by the same conditions every request uses, and must be
  able to use that verb on it itself, by the same decision every request gets
  (so a viewer holding a write grant cannot share write); the share may not
  outlive the latest of those sources. A project shared as `read` or `write`
  also reaches the project's Tasks, so it must stand on a live grant naming
  that project (the steward's own or a Group's it belongs to) whose verb
  covers the share, and may not outlive that grant: a project held only
  through an Access-profile rule or a type-wide grant is refused
  (`STEWARD_GRANT_CONTENT_CAP`; the `steward.refuse` audit row names the
  condition `content_cap_exact`), since neither reaches a Task. That grant is
  held from the check until the share commits and then looked up again through
  the same grant condition the cap uses, so a revoke, an in-place edit or a
  handover to a task-bounded role at the same moment waits for the share or
  refuses it. One step-up per act, bound to the Group
  (`group.steward_grant`); no refusal spends it.
- New `DELETE /groups/{id}/grants/{grantId}`: any live owner or manager of the
  Group revokes any grant a steward shared there (step-up
  `group.steward_revoke`, bound to the Group, so one token revokes any one
  steward row there). Grants written any other way (manual, creation default)
  are not a steward's to revoke.
- These rows are the first with `origin: "steward"`. Bearers, Connectors,
  Agents and MCP never reach either act, administrators and operators hold no
  live role row, and `/grants` keeps `root` on every method. Every refusal is
  audited `steward.refuse` with the condition that failed. New full-tier live
  suite `npm run test:steward-grants` and its mutation drill
  `scripts/steward-grant-mutations.py`.

### Request a change: the panel opens above the window that opened it

- As a member, Project detail, Access & capabilities, Request a change opened the
  change request panel underneath the open window's backdrop, so the form was dimmed
  and could not be used. The panel sat on the modal layer (400) while the Project
  window draws on a higher one (1000, and 10000 on a phone), and a panel added to the
  page later does not win against a higher layer. The panel now has its own layer
  token, `--z-sheet`, above every window overlay in the dashboard. It is usable at
  once: focus moves into it, Escape closes the panel and leaves the window open, and
  focus returns to the Request a change button. The Knowledge page opens the same
  panel and is covered the same way.
- `RequestChangePanelLayer.test.tsx` reads every stylesheet, resolves each layer the way a
  browser does (tokens and `calc` included) and fails if any window overlay, scrim or
  backdrop would draw over the panel, and it fails when a new component starts opening
  the panel without being listed with what draws behind it. Four mutants in the
  frontend authority-edit drill each turn exactly the tests that guard them red.

### Windows clones: the repository pins LF line endings

- A clone made with `core.autocrlf=true` (the Git for Windows default, and what a
  Windows checkout used through WSL commonly carries) wrote `setup.sh`, the container
  entrypoints and the other scripts with CRLF line endings, and the stack failed on
  first start; only a fresh clone with LF fixed it. A new `.gitattributes` stores and
  checks out text as LF on every platform and marks images, fonts and archives binary.
  Seven files that were stored with CRLF are pinned byte for byte, so no stored file
  changes. If you hit the failure, clone again; the Windows install note in the README
  and the getting-started guide says how.
- `scripts/test-line-endings.py` clones the committed tree with `core.autocrlf=true` and
  requires the checkout to equal the stored files, every executable, `#!`, Dockerfile
  and COPY'd file to be LF, and `git add --renormalize` to stage nothing. Without
  `.gitattributes` the same clone must show CRLF (negative control), and `--self-proof`
  runs five mutants. Both steps are in the repository contract job.

### About and the sign-in page: the product links are live in every build

- The licence, source, documentation, Blueprint authoring and use guide and
  report-a-problem links on About, the GitHub link in its footer, the licence
  and source links on the sign-in page and the Blueprint guide link on the
  Blueprints page are links in every build. The `VITE_PUBLIC_BUILD` build
  variable that kept them as plain text ("Private working repo", "GitHub:
  linked once published") until the public repository existed is retired from
  the dashboard, the image build and `.env.example`. A leftover line in an
  older `.env` is ignored. The source link is labelled "Source".

### First install: the public address, an honest sign-in screen, named refusals and the upgrade path

- An onboarding pack names the address the browser used, port and scheme
  included. The frontend's nginx forwarded the host without its port and its
  own `http` scheme, so an install on `:8082` handed out
  `http://localhost/api`, and one behind a TLS proxy `http://` on an https
  port. It now forwards the `Host` header as it arrived and the scheme an
  outer proxy declares (`https` or `http` only). `RELAYHALL_PUBLIC_API_URL`
  and `TRUST_PROXY_HOPS` are documented and passed on by
  `docker-compose.yml`; left unset, nothing changes.
- `./setup.sh` asks for the public address (host name, scheme and port; by
  default `localhost`, `http` and the frontend port), writes `CORS_ORIGIN`
  from it, and for `https` also `RELAYHALL_PUBLIC_API_URL`. `DOMAIN`, which
  nothing read, is gone. An answer script for the previous questions still
  works. Keeping `.env` (the upgrade path) now ends with
  `docker compose build --pull` and `docker compose up -d --wait`, instead of
  a bare `up -d` that restarted the old images without migrating.
- An install from this tree builds the public presentation
  (`VITE_PUBLIC_BUILD=true` in `.env.example`): the sign-in page and About
  link the source, licence and documentation instead of showing "Private
  working repo". A build that does not read `.env` keeps its default.
- The sign-in and first-run screens say plainly, before anything is sent,
  when the browser reports an insecure origin: Account sign-in needs HTTPS
  or `localhost`, and an administrator created there could not sign in from
  that address.
- A board without a credential key set answers the first connection with
  `503 CREDENTIAL_KEYS_NOT_CONFIGURED` and tells the operator what to run,
  instead of a 500; Connect your agent says the same in its own words.
- The backend refuses to start with the `.env.example` placeholders for
  `JWT_SECRET` or `POSTGRES_PASSWORD`, naming the variable and the fix.
- `relayhall --version` prints the checkout's version. `/favicon.ico` is
  served instead of logging an error.
- `DEPLOYMENT.md`: a Domain and TLS section with a Caddy site and an nginx
  server block; the ordinary upgrade by tag, with the port from `.env`, the
  release build arguments, a comparison of `.env` with `.env.example` and a
  backup of the key sets wherever they live; the tested rollback for a
  schema-changing release; a restore drill into a scratch database; and
  removing the data directory under rootless Docker. The old development
  records under `docs/design-history/` and `.env.dev.example` are no longer
  in the tree.

### A fresh install provisions its key sets; the config file is readable by the backend; a second stack on one host is documented

- `setup.sh` generates the backend's four key sets once, with random values,
  into `relayhall.keys.env` (mode 600, ignored by git): the credential envelope
  keys, the telemetry pepper, the knowledge handle keys (32 bytes each, base64)
  and the knowledge assertion key (Ed25519, PKCS#8 DER in base64), each as a
  JSON object with its active id. A fresh install no longer answers its first
  credential issue with an error, and telemetry, MCP session records and
  knowledge search work from the start. No value is printed.
- A key is never regenerated or overwritten. Before it generates a set,
  `setup.sh` asks `docker compose config` what the backend would receive, so a
  value supplied another way (an override file, the shell, an operator's own
  `env_file`) is kept; a complete pair set by hand in `.env` is copied into the
  keys file unchanged; half a pair, or a value an override blanks, is refused.
  Re-running `setup.sh` on an install that has keys leaves them byte-identical;
  on an install from before this release (answer `no` to reconfigure) it adds
  them.
- `docker-compose.yml` passes the file to the backend as an optional
  `env_file`. Without the file the backend environment is exactly what it was,
  and an operator's own values still win. This needs Docker Compose 2.24 or
  newer (the README's requirement moves from 2.20).
- `setup.sh` makes `relayhall.config.json` readable by the backend's runtime
  user (mode 644; the file holds no secrets). It was written 600, so the
  backend silently ran on built-in defaults; a re-run repairs an existing file.
- `DEPLOYMENT.md`, the README and the getting-started guide document the key
  sets (install, backup apart from the dumps, upgrade) and running a second
  stack on one Docker host (`COMPOSE_PROJECT_NAME`, `POSTGRES_HOST_PORT`,
  `BACKEND_PORT`, `FRONTEND_PORT`, `CORS_ORIGIN`).
- `scripts/configure-github-repository.sh --protect` requires the four main
  fast-tier jobs by their current names (the retired `Backend build and tests`
  context could never report): `Repository and deployment contract`,
  `Backend type check and mocked tests`, `Frontend build and tests` and
  `CLI tests`. The Frontend unit-test shards and `Changed areas` are not
  required: a skipped matrix job reports under an unexpanded name that no run
  satisfies. `scripts/test-github-config.sh` derives the non-matrix jobs from
  `.github/workflows/ci.yml` and fails when the list differs, and refuses a
  list with a shard added or a main job dropped. `docs/publishing.md` and
  `docs/ci.md` say why.
- New contract steps run `scripts/test-first-install.py`: `setup.sh`
  non-interactively in a temporary directory against the real
  `docker compose config`, and nine mutants that must each turn it red.

### A body length limit counts characters, not UTF-16 units; the current-page test fails on the highlight itself

- A text field with a `maxLen` rule in a request body (the Report `title`,
  `summary` and `author`, and every other route that uses the shared body
  validator) is now measured in characters, the way the database columns and
  the Task routes measure them. A 500-character Report title made of emoji was
  refused with "must be at most 500 characters" because each emoji counted as
  two. Nothing that was accepted before is refused now, and the 501st
  character is still refused whatever its width.
- The sidebar's current-page test checks the highlighted entries before the
  announced page, so the earlier two-highlight bug fails on the highlight
  itself; the UI mutation drill gains a second control that restores the
  per-link character-prefix rule, which lights two entries.

### Universal change requests: the object targets (owners, default Verifiers, Charter, goal, roles, access and visibility on Projects, Phases, Tasks and Reports)

- Eleven more change-request targets, filed on both doors and over MCP, each
  about ONE object named by `targetId`: `project.owner`, `task.account_owner`,
  `report.account_owner`, `project.default_verifier`, `phase.default_verifier`,
  `charter.revision`, `phase.goal`, `task.roles`, `task.access`,
  `phase.access` and `report.visibility` (opening a closed Report only). Root,
  an administrator or the object's owner files them; `task.account_owner` is
  root's or an administrator's alone. Each is approved as filed or denied.
- The decision applies each one through the executor of its direct act, with
  the DECIDER as the acting principal: the Project and Task ownership acts on
  the decider's own session (a move into or out of a Group by root or an
  administrator, taking the decision's one step-up as its evidence), a new
  executor for a Report's account owner, the default-Verifier seam both
  direct routes now share, the Charter approval act (content and approval in
  one act, the decider the approver; a Group owner through the Group-owner
  arm with the decision's step-up), the Phase and roles writers, and the two
  access writers. Restricted access and Report visibility gain their first
  audit rows (`task.access.set`, `phase.access.set`, `report.visibility.set`).
- Authority never widens: before applying, the decider's own live reach on
  the object is checked at the action its direct door asks
  (`403 DECIDER_CEILING_EXCEEDED`, the step-up unspent); the principal a change
  puts on the object never decides it; the object's state and owner are
  re-read under its row lock at decide, and any difference lapses the request
  `TARGET_CHANGED`. The preview answers the object targets for a Project,
  Phase, Task or Report. The decide form names each target in words.
- The full tier's `test:change-request-targets` now runs the new object-target
  suite beside the identity one, and its mutation drill gains their controls.

### Agents can read the owner's Action Center queue: a read-only MCP tool and CLI command

- New read-only MCP tool `relayhall_action_items_list` (introspection plane, so
  it answers before bootstrap like the other reads) and CLI command
  `relayhall actions [list] [--kind] [--json]`, over the new
  `GET /notifications/actions/owner`. For a person's own Connector, or an Agent
  under it, they list the Decision, Verify, Stuck and Skill-review items that
  wait on the person's Account, as well as the caller's own, with the person's
  seen state, so the person can review and discuss them with any agent. The
  Account's items come from the Action Center's own code (one source: the same
  predicates and caps, not a copy).
- Each item gives its kind, the Task or approval id, how long it has waited and
  the board link. Its title, Project name and reasons appear only where the
  caller can read the Task (or Skill) it points at; otherwise the item is kind
  and id only. A Decision gives just its Task's title: the approval's kind and
  requester are kept only for a caller that can open the approval itself, which
  a Connector or Agent cannot. The queue never widens what the caller can read.
  An item's seen state is the person's mark for the Account's items and the
  caller's own mark for items only the caller holds.
- Read only: no decide, no mark-seen, no write of any kind over MCP or the CLI;
  acting on an item stays on the board, with step-up where the act needs it.
  Any other credential is answered with its own list, as before. New full-tier
  live suite `npm run test:action-items-owner` and its mutation drill
  `scripts/action-items-owner-mutations.py`.

### Phone toolbars: icon-only Search and a visible label for every icon-only button

- On a phone, a native tooltip never shows, so the icon-only buttons of the
  Tasks header and the Map toolbar had no visible name. Press and HOLD any of
  them (about half a second) and a small label appears next to it: Board and
  Map, Search, More, New task, and on the Map zoom out, zoom in, fit, Re-pack
  layout, Show as list and Map and list. The label goes when you let go, when
  the pointer leaves, when focus moves away, on Escape or when anything scrolls.
  The long press itself does nothing else: it does not press the button, and
  the browser's own text selection and long-press menu are suppressed. A mouse
  resting on a button at phone width, and keyboard focus, show the same label.
  It is one shared component (`LabelTip`): a `role="tooltip"` bubble that points
  at its button with `aria-describedby` only while it is shown (and only when
  it adds words the accessible name does not already say, so a screen reader
  never hears a name twice), kept inside the screen (centred above the button,
  below it when there is no room, clamped at the edges), in the theme colours
  at 4.5:1 or better in all three themes, and it never moves anything.
- Search is now icon-only on a phone (its name, "Search and filter", is kept
  for screen readers and shown by the long-press label), so the Tasks header
  line no longer reaches under its edge fade: at 375 px it was 11 px too wide,
  and at 320 px 24 px too wide, which left More partly hidden at rest. The
  hamburger's indent now belongs to the title only, so the row of controls that
  wraps under the title may use the full width.
- Wider than 768 px nothing changes: the label, the icon-only Search and the
  indent are all phone rules, and the native tooltips stay as they were. Checked
  pixel for pixel against the previous release at 1280, 1024 and 769 px in the
  relay-dark, relay-light and high-contrast themes.
- The phone census (`scripts/mobile-overflow-census.mjs`) now also reads every
  control of the Tasks header clear of the fade at rest, Search icon-only with
  its name, and a real long press (touch input) on every icon-only button of
  both rows at 375 px and 320 px: the label shown, inside the screen, nothing
  moved, no click fired, gone on release, shown by a resting mouse and by
  keyboard focus, and the label read in all three themes (contrast and axe).
  Frontend only, no migration.

### Fast tier: the Frontend unit tests run as three parallel shards

- The fast tier's critical path was one serial step: `npm run test:unit`, a single
  vitest worker over every unit-test file, 628 s on 22 October 2026 and 852 s on
  24 October inside a Frontend job of about 1250 s. The same files now run as
  three jobs of the new matrix `frontend-unit` (`Frontend unit tests (shard 1 of
  3)` to `(shard 3 of 3)`), in parallel with the `frontend` job, which keeps the
  type check, the build, the boot-hash pin, the axe smoke set, the Blueprint and
  feature-area proofs and the timezone control. Each shard keeps the command
  shape of the serial step (`NODE_ENV=test`, forks, one worker). Measured on one
  build host: 349.8 s for the serial step; 120.4 s, 124.9 s and 125.0 s for the
  three shards (232 files, 3,416 tests in both, the same files and the same
  counts); the unit tests now cost the slowest shard, not the sum.
- Nothing is tested differently, and that is proved rather than assumed.
  `scripts/frontend-test-shard.py check` (a step of the `frontend` job) takes the
  file list from vitest's own Node API, with the exclusions read out of the
  `test:unit` script, and requires every file to be in exactly one shard: a gap,
  an overlap, a foreign path and an empty shard are each refused, and then it
  asks vitest what each shard's filters actually select (a filter is a substring
  match, so `a.test.ts` would also select `a.test.tsx`) and requires that to
  equal the assignment. Each shard repeats that selection proof for itself before
  it runs. The assignment is computed, not listed: a new test file is placed the
  moment it exists. `scripts/frontend-test-shards.json` holds only a measured
  cost per file, used to balance the shards, regenerated by
  `frontend-test-shard.py weights --report <vitest json report> --write`;
  missing or stale costs affect balance only and print a note.
- `scripts/test-frontend-test-shard-gate.py` (a step of
  `repository-contract`, no node needed) is the control: one defective plan per
  failure class, each required to go red in its own class, and a correct plan
  required to pass. Rule 10 of `scripts/check-workflow-shape.py`, with its own
  cases in `scripts/test-workflow-shape-gate.py`, holds the workflow side: the
  matrix is exactly the declared shard list with no `include` or `exclude`,
  `fail-fast: false`, the shards have the same `needs` and `if` as `frontend`, the
  shard step is the one command cut for the declared count, and no job still runs
  `npm run test:unit` serially. Three gate names joined `scripts/ci-gate-steps.txt`;
  the two workflow copies stay byte-identical; the Frontend job keeps its name.
  `docs/ci.md` describes the shards, how to rebalance and how to change their
  number.

### My connections: the credential actions say what they touch

- On a connection's Advanced tab the red button used to read "Disable" and, with
  one press, revoked only the credential picked in "Credential to edit" - while
  it read like a switch for the whole connection. It now reads "Revoke this
  credential", and one press only opens an in-page confirmation that names the
  credential (label, key id, transport and full id) and says: calls using it
  will be refused, the connection's other credentials are unchanged and the
  connector stays enabled. A second, explicit press ("Yes, revoke this
  credential") revokes it; Cancel and Escape back out and post nothing. Focus
  moves into the confirmation when it opens and returns to the button when it
  closes. The word "disable" no longer describes a single credential anywhere
  on the tab; disabling a whole connector is unchanged where it lives (People).
- A connection that holds more than one credential now starts the picker on
  "Choose a credential..." instead of guessing the first live one, and Revoke,
  Regenerate and the permissions entry stay unavailable until one is picked.
  A connection with exactly one credential stays preselected. A pick that later
  vanishes still never silently switches to another credential. Setup keeps
  showing its instructions without a pick.
- "Regenerate credential" now says, under the buttons and in the notice after
  it, that it replaces the secret of the picked credential only, that the old
  secret keeps working for 24 hours (the request now sends that window
  explicitly; it is the board's default), and that it is not a revoke. The
  notice names the NEW key id the one-time secret belongs to and the key id it
  replaces, and the button is available only for a live credential (a replaced
  or revoked one is refused by the board anyway).
- The confirmation's "Yes, revoke this credential" button is locked while the
  row is busy, like the button that opened it. When a picked credential has
  vanished after a refresh, the scopes section says to choose another one
  instead of claiming no credential exists.
- Frontend only: no route, scope, migration or backend change. The audit reason
  stored on a revoke now reads "revoked by its owner from My connections".

### The connector's ring: wake, catch-up, local policy and unattended runs

- `relayhall connector run` becomes the connector's long-running daemon when
  the connector's folder holds an enabled `ring.json`. It holds the board's
  wake socket (`?wake=2`) with its own token in the header, acknowledges each
  wake at once and reports what it did on the same socket (`wake.outcome`:
  started, finished, refused or notified, with a reason code). On every
  reconnect and every five minutes it catches up from the event feed
  (`task.ready`) and from its Verify and Stuck action items; work found that
  way is reported as a `connector.trigger` telemetry event.
- The local policy fails closed: the kinds it acts on, at most four runs at
  once, the working folder each Project maps to, a local hold, and a guard
  that never lets the connector verify work its own service or Agents did.
  `stuck` only ever notifies.
- An `implement` run (and a `verify` run for a service Verifier) mints a
  task-bounded Agent under the connector's Warrant, with the role's scopes and
  never more than the connector holds, claims the Task as that Agent, starts
  Claude Code (`-p --output-format stream-json --strict-mcp-config`) or Codex
  CLI (`exec --json --ignore-user-config`) with a configuration that holds only
  the run's own proxy, supervises it (deadline, whole process tree ended,
  named exit outcomes), writes the run's summary to the Task with credentials
  redacted, and revokes the Agent. The Agent's credential lives only in a
  private run folder that is removed when the run ends. Without a Warrant the
  mint becomes a pending Approval and the person is told once.
- The minted implementer Agent claiming a Task assigned to its parent connector
  is now proven on a disposable board (`npm run test:bound-agent-claim`), as is
  why the alternative (the connector claims, the Agent works) cannot hand back.
- Windows toasts name only the Task's short id, the kind and the board link.
- `check` now validates `ring.json`, reads the wake status frame and says when
  the registered task still has the old fifteen-minute limit; `status` shows
  the ring. The per-user task no longer has an execution limit (a run lives in
  the daemon); the one-cycle run ends itself after fifteen minutes instead.

### Antigravity in the local connector, a wider harness token, and a read boundary for new connectors

- **The harness token has sixteen scopes.** The Claude Code, Codex, VS Code
  and Antigravity templates of Connect your agent now also mint
  `knowledge-contents:read` (research through the board's knowledge sources),
  `personalities:read`, `blueprints:use`, `projects:write` and `phases:write`.
  `blueprints:use` is not read-only: it previews and instantiates a published
  Blueprint, which creates Tasks. It is not `blueprints:read` (no version
  history or ledger). Instantiating also needs `projects:write`, and
  `phases:write` for a Blueprint with Phases, so a new harness token
  instantiates a Blueprint, Phases included, and does not only preview it.
  Those two are the ordinary write verbs of Projects and Phases, not
  Blueprint-only: object grants decide which ones the connector may write.
  Still never `root`, an `:admin` scope or `services:write`. The local
  connector's `check` asks for the same sixteen; a connection made earlier
  keeps its credential unchanged until it is widened on the Credentials page.
- **`relayhall connector install --harness antigravity` writes Antigravity's
  MCP config.** One stdio server entry, `relayhall`, in
  `~/.gemini/config/mcp_config.json`, recognised by its marker field
  `env.RELAYHALL_CONNECTOR`. Before changing an existing file the installer
  copies it, byte for byte, beside it (`mcp_config.json.relayhall-backup-<UTC
  timestamp>`, owner-only where the platform allows), unless the file holds
  another credential, which is never copied: the installer then writes its
  entry without a backup and says so. That holds whatever the credential's
  field is called, including a long name such as
  `mcpServers.context7.env.CONTEXT7_API_KEY`. A second run changes
  nothing and makes no second copy; other servers and keys keep their values and
  order; a file with comments, trailing commas or a key given twice is refused
  before anything is written; `uninstall` removes only the `relayhall` entry
  (and puts back an entry it replaced). The entry starts the local proxy and
  holds no token.
- **`relayhall connection-skill install --harness antigravity`** writes the
  connection skill to `~/.gemini/antigravity/skills/relayhall-connection/`,
  Antigravity's global skills folder; `connector install` does the same.
- **New connectors read the board and their own folders only.** The bootstrap
  prompt gains one line, and the reviewed source of the
  `relayhall-connector-bootstrap` Skill the same sentence as a ground rule:
  read the board through MCP and the connector's own folders (its MCP entry,
  its local connection skill and its state folder); never the owner's private
  working set, other sessions' scratchpads or other hosts. When the local
  connection skill is missing, the Skill asks the person to install it and
  reports the gap instead of looking for a checkout. The
  Skill's new text reaches connectors once an administrator publishes it as the
  next Version (see docs/connector-onboarding.md). No migration.

### Phone toolbars: icon-only Map buttons, the task count first, New task never cut off

- On a phone, the Map view's Re-pack layout, Show as list and Map and list are
  now icon-only buttons (the same icons as before, 44 px squares). Their words
  stay as the accessible name, so a screen reader still hears "Re-pack layout",
  "Show as list" (or "Show as map" while the list is shown) and "Map and list",
  and each button carries a tooltip with the same words. The scrolling line is
  about a quarter shorter (908 px instead of 1198 px of controls), and the "N tasks in view" count now stands at the
  start of the line, so it is seen without scrolling at 375 px and 320 px
  instead of at the far end of a line about three screens long.
- On the Tasks page, New task was cut about 7 px under the edge fade at 375 px
  until you scrolled the header line. It now stands BESIDE the scrolling line,
  at the end of the header, and is never part of it: it is fully visible at
  375 px and at 320 px, clear of the fade. The view switch, Search and More
  still scroll as one line next to it, and the tab order is unchanged (New task
  is still last).
- The edge fade of the header line is now clipped to its padding box, as the
  Map toolbar's is, and the 44 px touch size now holds for both rows up to
  768 px (the segmented options and the compact buttons were 36 px at exactly
  768 px).
- Wider than 768 px nothing changes: the new header wrapper has no box of its
  own there, and every new rule sits in the narrow-screen block. Checked pixel
  for pixel against the previous release at 1280, 1024 and 769 px in the
  relay-dark, relay-light and high-contrast themes.
- The phone census (`scripts/mobile-overflow-census.mjs`) now also reads the
  rows at rest: New task fully visible and clear of the fade, the count seen
  without scrolling, the three buttons icon-only with a real accessible name
  and a tooltip, the touch floor (also at 768 px) and an axe-core pass. Frontend
  only, no migration.
### Verification modes per Task: human, service or none

- Each Task now reads a verification mode. `human` and `service` follow from
  the Verifier (a person, or a `service` principal or an Agent named as
  Verifier) and are never stored. `none` is the one stored choice (migration
  170): the Task has no Verifier, and its finish completes it straight away, so
  the next Task in a chain can read the Report and carry on. Only the final
  result of a long automated chain then needs a person to verify it.
- Who may set `none`: the Task's Shepherd, an administrator or the Account,
  never an Agent and never a principal of the implementing chain. It is set at
  creation (`POST /tasks` and `relayhall_task_create` take
  `verificationNone: true`; an inherited default Verifier is displaced and the
  displacement is audited) or with `PATCH /tasks/{id}/roles`
  `{"verificationNone": true}` while the Task is To Do and has never started.
  Assigning a Verifier clears it, and once cleared it cannot be set again.
  Every set and clear is an audit row and a Timeline entry.
- `POST /tasks/{id}/finish` on a `none` Task completes it in the same
  transaction, completes Subtasks waiting in Review, and makes dependent Tasks
  ready, which also rings their connector. A setter that shares the
  implementing chain is refused at finish (`VERIFICATION_NONE_SELF_SET`). A
  move to Review on a `none` Task is refused. An assigned connector can claim a
  `none` Task with no Verifier. A `none` Task is never listed as "without a
  usable Verifier".
- A `service` Verifier can verify through a task-bounded `verifier` Agent
  minted under its own live Warrant. The chain guard means a connector, or one
  of its Agents, never judges work its own chain did. The guard covers the
  execution connector, everyone who ever claimed or handed back the Task, and
  every implementer Agent, together with their chains. A person who is the
  Verifier is never refused.
- The dashboard shows a "No verification" badge on the Task card and the Task
  page, and the mode beside the Verifier. The Blueprint preview flags each
  `none` Task and warns when no Task in the chain is verified. A Blueprint
  Task may carry `"verification": "none"`.
- The connector wake: a connector is never rung to verify a Task in its own
  chain (the same guard). A connector with any wake=2 socket open is rung for
  verify and stuck. A native-review verify wake is rung once per review.

### The Map view's controls are one sideways-scrolling line on a phone

- On a phone the Map view's control area wrapped onto five rows and took about
  half the screen above the map: zoom out, zoom in and fit, Re-pack layout,
  Horizontal and Vertical, the Reports Collapsed and Expanded switch, Show as
  list, Map and list, and the task count. At 768 px and below they are now ONE
  line that scrolls sideways inside itself, the same way the Action Center
  tabs do. The page never scrolls sideways, every control keeps its label and
  its place in the tab order, a soft edge fade shows on the side where more
  controls are hidden, and the count sits at the end of the line. Every control
  stands at the 44 px touch size and on one shared top edge.
- A control that takes focus (keyboard, switch or screen reader) is scrolled
  fully into view. A browser leaves a control that is half hidden at the edge
  half hidden; the toolbar rows now bring it in, moving only the row (never the
  page).
- The same fault was checked on the Tasks page at 375 px and 320 px: the view
  switch, Search, More and New task wrapped, with New task dropping onto a row
  of its own. They are now one line that scrolls inside itself as well, and the
  More menu still opens in full under its button instead of being clipped by the
  scrolling line. The board's status tabs already scrolled; they now share the
  focus-into-view behaviour.
- On screens wider than 768 px nothing changes: every desktop rule is untouched
  (the phone rules sit in their own narrow-screen block), checked pixel for
  pixel against the previous release at 1280, 1024 and 769 px in the relay-dark,
  relay-light and high-contrast themes.
- `scripts/mobile-overflow-census.mjs` now reads the Tasks page in Board and
  Map view (with the Map's recorded graph) and fails when a named control row
  wraps, is clipped without scrolling, or leaves a control out of reach. Frontend
  only, no migration.

### The local connector: `relayhall connector install | check | status | uninstall` on Windows

- **One install line now does the install.** `relayhall connector install
  --harness <claude-code|codex|vscode|antigravity> --board <origin>` asks for
  the connector's token once at a hidden prompt (or one line on stdin with
  `--token-stdin`), never from the command line or the environment, checks it
  against the board (whoami and an MCP `initialize`, HTTPS only), and stores it
  with Windows DPAPI in the CurrentUser scope under
  `%LOCALAPPDATA%\RelayHall\connector\<name>\`. It refuses the global `--token`
  and ignores `RELAYHALL_TOKEN`.
- **The client never holds the token.** Install writes the client's MCP entry
  (Claude Code `.claude.json`, Codex `config.toml` in a marked block, VS Code
  `mcp.json`) to start `relayhall connector mcp --name <name>`, a stdio MCP proxy
  that reads the token from custody and forwards each message unchanged to the
  board's `/api/mcp` with the bearer. The proxy never follows a redirect and
  never writes the token to disk, stdout or stderr. Antigravity's configuration
  is not edited yet; the entry is printed instead. An earlier entry under the
  same name is kept alone (never a copy of the whole file) and put back on
  uninstall; an earlier entry that carries a credential (an `Authorization`
  header, a bearer, an environment token, anything shaped like a secret) is
  never replaced: install names the file, entry and field, never the value,
  and says plainly when it is the very token being installed (do not revoke
  it). A file that cannot be rewritten safely is refused before anything is
  stored, and a connector keeps the `--alias` it was installed with until it is
  uninstalled. On a loopback board the connector never uses an environment
  proxy, and a reply cut off on the wire still gets a JSON-RPC error.
- **A per-user sign-in task.** Install registers `RelayHall Connector <name>`
  in Task Scheduler for the signed-in user only, least privilege, no
  administrator rights, restarted on failure. In this version the task's
  `relayhall connector run` confirms custody and exits; the usage collector and
  the wake receiver come in later releases.
- **`check`, `status`, `uninstall`.** `check` verifies custody, the board, the
  principal, the harness scope set and an MCP round trip through the real
  proxy, and exits 0 only if all pass. `status` prints names, ids and states.
  `uninstall` removes exactly what install recorded and nothing else.
- **macOS and Linux** are refused with a clear message (exit 3), by every
  verb, until their keystores are supported; set those clients up by hand.
- **Dashboard.** Under the install line the manual configuration blocks now
  fold into one closed "Set up by hand instead" disclosure that says they put
  the token in the client's configuration, and the install copy says what the
  installer does and where it runs. A session that cannot delegate part of the
  harness set is told which scopes the token will lack, by name, and the
  authority sentence counts against the whole set.
- No migration, no backend change.

### One connector per harness: the Connect your agent wizard makes one token and a published connector

- **Four harness templates.** Claude Code, Codex, VS Code and the new
  **Antigravity** each make one connector with one token. The token is pinned
  `any` (it works on the REST routes and on MCP) and carries the agent working
  set plus `telemetry:write`, `services:read` and `principals:read`, so one
  credential can serve MCP, report presence and usage quotas, and mint
  task-bounded Agents. It never carries `root`, an `:admin` scope or
  `services:write`, and the wizard offers that set and nothing above it. Generic
  MCP client, API script and the messaging gateway are unchanged.
- **Published on creation.** The wizard registers the connector with its first
  descriptor (telemetry tier and product: `full` for Claude Code and Codex,
  `presence` for VS Code and Antigravity) and publishes it in the same call. The
  wake needs exactly one published service per connector and quota reports need
  the declared product, so a harness connection no longer starts as an
  unpublished draft that has to be repaired by hand. Registration, descriptor and
  token commit together or not at all.
- **One install line.** The last wizard step leads with
  `relayhall connector install --harness <harness> --board <origin>` and shows
  the token once, in its own block, for the installer's hidden prompt. The
  install line never contains the token. The manual configuration blocks stay
  below it and now say they put the token in the client's own configuration.
  The `relayhall connector` command itself arrives with the local connector
  entry above; My connections re-shows the install line for connections made
  from a harness template.
- **API.** `POST /services` accepts `descriptor` for a connector registration
  (validated, published as version 1, service moves to `published`, all in the
  registration's transaction; `telemetryTier` defaults to the declared tier). A
  descriptor on a non-connector registration is refused. No migration.
- Docs: new "One connector per harness" section in
  `docs/connector-onboarding.md`, a pointer in `docs/harness-support.md`, and
  `docs/services.md` describes the one-call registration.

### The Action Center no longer scrolls sideways on a phone; the same fault is fixed on three other pages

- At phone width the Action Center page stayed put only until you looked at it:
  its five tabs are wider than a 375 px screen, and the page frame turned that
  into a sideways scroll of the whole page (the title cut to "ion Center", the
  tabs cut to "ons"). The tab row now scrolls **inside its own row**; the page
  and its title stay fixed. The tabs keep their natural width, the selected tab
  is scrolled into view when the page opens and whenever you change tab (only
  the row moves, never the page), and a soft edge fade shows on the side where
  more tabs are hidden. The arrow keys, Home and End and the single tab stop are
  unchanged.
- The fix is in the shared segmented-control recipe, so every control built on
  it (the Board and Map switch, the Timeline filter, the Connections bootstrap
  switch, the task timeline switch) is now capped at its column and scrolls
  inside itself instead of widening the page, on screens 768 px wide and
  below. On wider screens the controls are exactly as before (checked pixel for
  pixel at 1280 px in all three themes).
- A real-browser census at 375 px and 320 px of every dashboard route found
  four more places that pushed the page sideways, all repaired the same way (let
  the box shrink, wrap the long word): a long unbroken word in a Timeline row,
  the two-column system status card on the Dashboard at 320 px, the title row of
  the Personalities page, and the file chooser of the knowledge source
  registration on the Services page at 320 px.
- New `scripts/mobile-overflow-census.mjs` serves the built dashboard against a
  stubbed API in headless Chromium and fails when any route scrolls sideways at
  375 or 320 px (it reads the shell containers too, because the page frame hides
  overflow from the document itself). It needs Chromium and Playwright, so it is
  a manual drill and not part of CI. Component tests and stylesheet pins for the
  control and for each repair run in the frontend job. Frontend only; no
  migration.

### Sidebar widgets can be drawn as a sidebar section

- A plugin sidebar widget can opt in with `ui.sidebar_widget.frame: "section"`.
  The dashboard then draws it as one more section of the sidebar instead of a
  boxed block: a folding heading in the style of the navigation group headings,
  and the widget's frame directly under it at the full sidebar width. The
  border, background, rounded corners and inner padding are gone, so the rows
  inside gain the width the padding took.
- Folding, its remembered state, the heading as the disclosure control and the
  compact rail (which hides widgets) are unchanged. The option is per widget:
  the identity widget and every widget that does not declare it render exactly
  as before.
- The field is the exact string `section`; absence keeps the boxed block and
  any other value refuses the installation with `PLUGIN_SIDEBAR_WIDGET_INVALID`
  (as for `grow`). The declared height is still bounded to 48..240. The plugin
  registry carries `frame: "section"` only when declared. No migration.

### The Action Center: one place for what needs you, the Timeline and Agent sessions

- The notification centre is now the **Action Center**, at
  `/dashboard/action-center`, with a left-menu entry right under Dashboard.
  Its tabs are Notifications (Needs your action), Timeline, Approvals, My
  requests and **Agent sessions**, which moves here from the left menu. The
  old addresses keep working: `/notifications` and `/sessions` open the
  Action Center (the Agent sessions tab for `/sessions`), with every link
  parameter kept, so a bookmarked approval or session link still opens what it
  named.
- The Timeline's filters fold into one compact line: a search box, a chip for
  each filter that is applied (each removable on its own) and a **Filters**
  button. Unfolded, they are grouped: scope, type, project and phase, person,
  dates, access changes.
- **Timeline search.** `GET /notifications/timeline` takes `q`: rows whose
  object title or label holds the text, in any case. It searches only what you
  can already see, inside the same query as every other filter, so a page is
  never short and nothing you cannot read ever matches.
- **Mark as seen.** Each item under Needs your action can be marked seen, one
  at a time or with **Mark all seen** (in the list and in the bell's popover).
  A seen item stays listed until it is resolved; the bell counts only unseen
  items, and an item that comes back (a Task in Review again, a new stuck
  episode) is unseen again. New `POST /notifications/actions/seen` (session
  and bearer, `tasks:read`); `GET /notifications/actions` gains `seen` on each
  item and `counts.unseen`. A mark is per person and can name only your own
  items.
- Migration `169_notification_action_seen.sql` adds the per-person seen
  marks. Nothing else in the schema changes.

### Step-up waits out a reused sign-in and asks again by itself

- When your identity provider reuses a recent sign-in instead of asking you
  again, the "Confirm it's you" dialog no longer shows a red refusal with a
  "Try again" button. It counts down to the earliest moment a fresh
  confirmation can pass and then asks your identity provider again by itself,
  in the same sign-in window. Step-up still happens once per act and once per
  bulk revoke batch.
- The provider does not yet say how long it reuses a sign-in, so the dialog
  waits a cautious 35 seconds and says so. When a refusal carries the reused
  sign-in's time or the provider's window, it waits only as long as needed.
- Cancel always stops the countdown. The dialog asks again by itself at most
  twice; a third reuse shows the usual message about who can change how the
  provider is asked. Every other refusal is unchanged. The countdown is
  announced to screen readers when it starts and when it ends, not every
  second, and keyboard focus stays in the dialog.
- The kept sign-in window moves itself back to your identity provider when the
  dialog asks, so the automatic retry works even though the board's
  cross-origin opener policy cuts that window off from the dialog. It only
  goes to the provider the board named for that request, and it closes itself
  when you cancel, close the dialog, or after ten minutes. If the browser
  blocks the sign-in window from reopening by itself, the dialog asks for one
  click instead of refusing.
- One reused sign-in is counted once even when it is reported twice, so the
  dialog really asks again by itself twice. After the second automatic retry
  the message no longer suggests waiting and trying again.
- Needs your action lists a kind of item this dashboard does not know yet
  under "Other", so the bell never counts an item it does not show. The
  Timeline's "Load more" keeps keyboard focus while a page loads, and a link
  with `?type=access` turns on the Access changes switch.
- Frontend only. No backend change and no migration.

### Security: Node.js patched for CVE-2026-111497

- CVE-2026-111497 is a flaw in the Node.js Brotli decoder that can allow
  remote code execution where a process decompresses attacker-controlled
  Brotli data. It is fixed in Node.js 22.23.4, 24.22.1 and 26.12.1.
- Every Node image RelayHall builds on or runs is now Node.js 22.23.4,
  pinned by digest: the backend image (build and runtime stages), the
  frontend build stage, both development images, the example plugin, the
  setup script's password-hash helper and the full-tier CI job container.
  Before, they were floating tags (`node:22-bookworm-slim`, `node:20-alpine`,
  `node:22-alpine`, `node:22-bookworm`), so the Node that ran depended on what
  the build host had cached.
- The images that used Node 20 move to the patched 22 line. Node 20 is past
  its end of life and receives no security fixes, so pinning a fixed 20
  release would freeze an unpatched runtime.
- The example plugin's image is Debian-based now; its non-root user is created
  with `groupadd`/`useradd` (same name, UID and GID 1002).
- A new repository gate, `scripts/check-node-base-images.py`, fails CI when a
  Dockerfile `FROM`, a workflow or compose image, or a shell script names a
  Node image without a digest, without an exact release, on a line with no
  patched minimum, or below that minimum. Its control is
  `scripts/test-node-base-image-gate.py`. Both run in the fast tier's
  repository contract job.
- No application code change and no migration. A running deployment is
  patched only once its images are rebuilt from this release; check with
  `docker exec <container> node -v`.

### Needs your action and the Timeline, the dashboard

- The Notifications tab is now "Needs your action": only the open items that
  wait on you, grouped as Decisions, Verify, Stuck and Skill reviews, with the
  longest-waiting item first in each group. Each row says why it waits on you
  and for how long, and links to where you act on it. There is no read state:
  an item leaves when it is resolved. A group that reached its cap of 200 says
  so.
- The bell's number is the count of those items and nothing else. Its popover
  lists them under a pinned header and footer; only the list scrolls. The
  footer links "All notifications", "Timeline" and "Approvals".
- The Timeline tab lists every change you can see, newest first and grouped
  by day. The next page loads as you reach the end of the list, and a "Load
  more" button does the same from the keyboard. You can filter by type
  (several at once), project, current phase, person, from and to day, and My
  work; access changes are hidden unless you turn them on. The filters are in
  the link. A divider marks what is new since your last visit, and while the
  tab is open it checks every 30 seconds and offers "N new — Show".
- The Timeline says when a read took too long (`503 TIMELINE_READ_TIMEOUT`)
  and suggests narrowing the filters. When a page brings approval or skill
  decision rows that belong higher up the list, it places them by time and
  says so.
- The dashboard card is now "Needs your action" (the first six items), and
  the Activity widget shows the newest eight Timeline rows. Before, it never
  rendered.
- The dashboard no longer calls `GET /tasks/notifications*` or
  `GET /dashboard/activity`. The routes stay unchanged until the retirement
  release. The old page note that some link filters were not applied is gone.
  No backend change and no migration.

### Sidebar widgets can grow to fit their content

- A plugin sidebar widget can opt in with `ui.sidebar_widget.grow: true`. It
  starts at its declared height and then takes the content height its own
  frame reports, up to a host ceiling of 1600 px, so a long list shows in
  full with no scroll bar inside the widget and the sidebar scrolls as a
  whole. A report above the ceiling is clamped, never trusted.
- The field is a boolean and defaults to false; any other value refuses the
  installation with `PLUGIN_SIDEBAR_WIDGET_INVALID`. The declared height is
  still bounded to 48..240, and a widget without the field is sized exactly
  as before. The plugin registry carries `grow: true` only when declared.

### Grants: no redundant creator grants, a checked bulk revoke, and step-up on every revoke

- Creating a Task, a Report or a Project writes the creator's (and a
  Connector's or Agent's human sponsor's) read and write grants only when the
  authorization engine says they add somebody's access or what the holder
  may delegate (warrant, assignment and mint ceilings read the holder's own
  grants). An administrator whose role derives root and a holder of a
  covering type-wide grant or profile rule get no row; an owning Account, an
  author, an operator and a Connector keep theirs as their delegation
  source. The policy audit row is still written and says when no grant was
  needed.
- `POST /grants/bulk-revoke` (signed-in, root, not on MCP): at most 500 grant
  ids per call, a dry run by default that writes nothing, and a verdict per
  id from the authorization engine itself. A real run needs a step-up bound
  to the exact id set, re-checks every id live, removes only those that still
  change nobody's access (each with its own audit row), reads every affected
  grantee's access back and rolls the whole batch back on any difference, and
  writes one summary audit row. Assignment grants are never removed here;
  plugin grants and anything the engine cannot evaluate are kept.
- Settings → Access grants: **Clean up redundant grants**, beside the paging.
  It checks every grant the current filter shows, shows the counts by verdict
  and a sample, then runs each batch after its own step-up and shows what it
  removed, kept or rolled back. No automatic retries.
- `DELETE /grants/{id}` now needs a login session and a step-up bound to
  `('grant.revoke', id)`, like editing a grant; bearer credentials are
  refused `SESSION_ONLY`. The Access page's Revoke asks you to confirm it is
  you. `relayhall grant remove` is refused for every bearer: revoke on the
  Access page.
- No migration.

### Knowledge sources register from their installer's bundle

- Settings → **Services** is new. Root or an administrator, signed in to the
  dashboard, uploads a knowledge source installer's registration bundle (its
  endpoint, a version 2 knowledge descriptor and the sha256 fingerprint of its
  TLS certificate), compares the fingerprint with the installer's console,
  ticks that it matches and confirms it is them. The board creates and
  publishes the Service, records the endpoint, the allowed networks of a
  private endpoint and the channel credential reference name, and records the
  fingerprint as confirmed, in one act with one audit row
  (`knowledge.source.register`).
- The page offers a **return bundle** for the installer: the Service id, the
  issuer, the board's assertion public keys and the lifecycle public key. It
  holds no secret.
- The page shows each registered source's state honestly: until the operator
  places the channel bearer under the reference name in
  `RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS` and restarts the core, searches of
  the source answer `unavailable:transport`. The operator's step is shown by
  name, never with a value. Once the reference resolves the card says
  "Channel credential in place", not "connected": the board still dials only
  through its default trust store, so the source's certificate must chain to a
  public certificate authority; the fingerprint is not pinned.
- A registration whose channel credential reference name is already in use is
  refused `REGISTRATION_CREDENTIAL_REFERENCE_TAKEN` before anything is written
  or the step-up is spent: a name that already resolves, an entry of
  `RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS` that is the same name once case,
  Unicode forms, invisible characters, whitespace and separators are folded,
  or a name any Service (retired included) records. A new endpoint can no
  longer inherit a bearer placed for something else.
- The read grant the source's readers need is made on Access grants by root,
  or an admin or orchestrator signed in; the page links there. The return
  bundle carries Ed25519 public keys only and refuses any other key type by
  name rather than cutting it down.
- `GET|POST /knowledge-source-registrations`,
  `GET /knowledge-source-registrations/{id}` and `.../return-bundle`: login
  sessions only (every bearer, a root bearer included, is refused), not
  offered over MCP; the registration burns a step-up bound to
  `knowledge.source.register` and the fingerprint. Duplicate endpoints,
  fingerprints and slugs, invalid bundles and an unconfirmed fingerprint are
  refused by name.
- Every refused registration is audited as denied BEFORE the refusal
  answers, so the denied row exists by the time the caller reads the answer.
  A failed audit write never changes the answer; it is logged as a warning.
- Migration 168 adds `knowledge_source_registrations`. See "Registering a
  knowledge source from an installer bundle" in docs/services.md.

### The Timeline stays fast on a large board

- A Timeline read runs in one read-only transaction with PostgreSQL's JIT
  compiler turned off. The Timeline's queries carry the access check for each
  kind of object, and on a large board their estimated cost passed the JIT
  thresholds: compiling one statement took about seven seconds, for a read
  that takes milliseconds. Pages now answer in tens of milliseconds on a
  board of 100,000 feed rows.
- Each Timeline statement has a five-second ceiling. A statement that reaches
  it fails only that request, with `503 TIMELINE_READ_TIMEOUT`.
- A date filter is read through the date index and bounded by the first and
  last row inside the window, so a narrow window with few rows you can see no
  longer walks the rest of the feed.
- Approval and Skill-version rows are read at most one page at a time per
  page of the Timeline. A long stretch of them continues on the next page;
  each row still appears exactly once.
- Authorization is unchanged: it still runs inside the query. No migration.

### Knowledge search console and side-panel reader

- The Knowledge page is now a search console over the sources you may read.
  The scope selector lists each source with its compartments; results are
  grouped by source in the source's own order, and each names its source and
  score.
- **Why this matched** opens an explain view for a result, built only from
  what the answer already carries: source, score and position, the words of
  your query found in the title or snippet, kind, category and the categories
  searched, compartment, update time, archive and whether it is a section of
  a larger item. It sends no request.
- Selecting a result opens it in a shared side-panel reader through the
  governed get route: the text in a quoted frame that names its source, never
  rendered as markup, with Expand, Next byte window, the digest and the
  provenance, including a v1 answer's compartment.
- One map of every code the knowledge routes answer with, shared by the
  reader and the search console. An access refusal is one sentence that names
  no cause, with its audit reference. A source that is unavailable for now
  (unavailable, timed out, transport, rate-limited) says so and offers Retry;
  a source answer the core could not read says so and offers Retry; a link
  that is no longer valid (a malformed, tampered or retired handle, a bad
  continuation) says to search again; a refused search shows the core's words
  for its own input; an unknown code is a generic failure with Retry, never
  the access sentence. Audit references are kept in both forms the core mints.
- The coverage panel gives a verdict (complete, partial, no source answered,
  nothing searched) and names each degraded source: unavailable (transport or
  rate-limited, with the wait), timed out, refused by the source or by
  policy, partial, not searched. An empty list says which kind of empty it is.
  A source list that fails to load offers Retry, and an unreachable service
  is said so.
- No new route, field or authority: the page calls `GET /knowledge-sources`,
  `POST /knowledge-queries` and `GET /knowledge-contents`, the routes the MCP
  knowledge tools use, and the core filters every answer. A new live suite
  (`npm run test:knowledge-console`) proves with two Accounts that a caller
  without access to a source sees nothing from it, and a seventeen-control drill
  (`scripts/knowledge-console-mutations.py`) runs in the full tier.
- See docs/knowledge-search.md. No migration.

### Needs your action and the Timeline, the backend

- New `GET /notifications/actions` ("Needs your action"): the open Decisions,
  Verify requests (including a Task in Review that has no usable Verifier,
  sent to its account owner), Stuck Tasks and Skill reviews that wait on you.
  Each item is derived from current state and leaves when it is resolved. The
  bell's number is its total. Decisions and Skill reviews reach login sessions
  only.
- New `GET /notifications/timeline`: every change you can see, newest first,
  filterable by type, Project, Phase, person, date and My work, and paged so
  that no row repeats or goes missing. Each kind of object needs its own read
  scope, and the check runs inside the query, so a `tasks:read`-only bearer
  sees Task rows and nothing else. Access changes are hidden unless you ask for
  them.
- New `POST /notifications/timeline/seen`: records your own "last seen"
  position. It never moves backwards, and it never goes past the newest row
  you can see.
- Migration 167 adds four indexes (feed type, date and person; approval time).
  Nothing else changes in the schema.
- Feed rows now say what changed: a Task update lists the field names (never
  the values), and a public stream entry or a handover is announced. Report,
  Phase, Skill and Task writes, and access changes, record who did them, so the
  person filter finds them. This includes a Phase or Report created through the
  API or MCP, the Subtask approve, reject and skip routes, a Task breakdown and
  a Verifier's manual rejection.
- The legacy file notifier is removed. Nothing read it.
- The notification history routes and `GET /dashboard/activity` are unchanged.
  They retire one release after the dashboard moves to the new routes. No MCP
  tool reads the new routes.

### Access grants: paged, hand-made by default, origin on every row

- Settings → Access grants reads one page of 50 at a time instead of every
  grant at once, with **Load more grants**. It opens on hand-made grants only
  and says how many system-made and unknown-origin grants the view hides.
- Each row shows its origin: **Hand-made** (the Access page, the CLI, the API
  or an approved request), **System-made** (a Task, Report or Project creation
  policy, an assignment, a Warrant or a Project creation default) or **Unknown
  origin** (no creation record), with the identity that wrote it. The origin
  is derived from the grants row and the audit ledger; see "Where a grant came
  from" in docs/grants.md.
- Filters for origin, resource type, permission, expiry (including expiring
  within 14 days) and resource state (live, archived, not found, every
  resource of a type), a search and a sort. Rows name the Task, Report,
  Project or Phase title, and a Group grantee by its name.
- Edit and Revoke are one inline pair of equal controls at every width, and
  are disabled together while a save or a revoke runs. A grant made on the
  page is placed at the top only when the view shows it; otherwise the first
  page is read again, with the resource title and the origin counts.
- Paging works across long titles: a text sort key is cut to 512 characters,
  so every cursor the list issues is accepted back and Load more reaches the
  end under every sort, 500-character titles included.
- `GET /grants` takes `limit`, `cursor`, `sort`, `made`, `verb`, `expiry`,
  `target` and `q`, all additive: without `limit` and `cursor` the answer is
  the same unpaged list as before. Its `root` ceiling is unchanged.
- `relayhall grant list` takes `--limit`, `--cursor`, `--made`, `--verb`,
  `--expiry`, `--target`, `--q` and `--sort`, and prints the next cursor.
- Settings → Identities folds each kind's disabled and terminated identities
  into a collapsed **Non-active** section with a count, and adds Status and
  Sort (handle, or last seen) controls. Settings → My connections folds
  connections that can no longer act (disabled, or a revoked, expired or
  replaced credential) the same way. Nothing is deleted.
- No migration.

### Group owners' acts and the manager lens

- A Group **owner** (a person holding a live owner role in the Group) can now
  do four things that only an administrator could before, each on a login
  session with a fresh step-up, never with an API key, a Connector or MCP:
  - appoint a **manager** from the Group's active members:
    `POST /groups/{id}/managers` (owners are still assigned by root only);
  - approve the **Charter** of a Project the Group owns, through the existing
    `POST /projects/{id}/charter/approve` with a `stepUpToken` (managers
    cannot; administrators and person owners approve as before);
  - move a Project or Task the Group owns to one of its active members, and
    move their own Project or Task into a Group they own:
    `PUT /projects/{id}/owner/steward` and `PUT /tasks/{id}/account-owner/steward`.
- Every refusal is named and audited before the step-up is spent; a holder who
  leaves the Group, is disabled or becomes an administrator loses these acts
  on the next request.
- `GET /principals/me/lenses` now answers the **manager** lens, with the Groups
  the caller stewards (owners first, with role, member count and featured), for
  anyone holding a live owner or manager role. Callers without one still get no
  `manager` key.
- No migration; no new MCP tool.

### One current page in the navigation

- The sidebar marked an entry as the current page when the address merely
  began with the same letters, so on **Advanced** (`/settings/access-manager`)
  the **Access** entry (`/settings/access`) was highlighted as well. An entry
  now matches only its own page and the pages below it, and when two entries
  match (a nested page) the longer one wins, so exactly one entry is
  highlighted and announced to screen readers as the current page.
- The same rule decides the sidebar's plugin entries, the mobile menu and the
  Settings section list; the dashboard entry is current only on the dashboard.

### Board filters: the selection leads each list, and every filter clears on its own

- In each list filter of the Tasks board - Priority, Status, Tags, Project
  and Phase, which the Map shares - the selected items now lead the list
  under a "Selected" heading, in list order, so a choice in a long list of
  Projects or Phases is found again at once. The filter's search box narrows
  the selected items and the rest alike. In the Phase filter the backlog and
  the selected Phases join the Selected group; the rest stay grouped by
  Project. The order is taken when the list opens: ticking or unticking an
  item in the open list leaves it where it is (so it never jumps away from
  the pointer or loses keyboard focus), and the next opening sorts it again.
- While a filter has a selection, a small x sits beside its button and a
  "Clear" action at the top of its dropdown. Either one empties that filter
  only, leaving exactly the state unticking each of its items would (the
  address bar, the remembered filters and the request the Board or the Map
  sends). "Clear All" still clears every filter.
- Each clear control is named for its filter for assistive technology
  ("Clear Project filter"), works from the keyboard, and is a separate control
  beside the filter button rather than inside it, so the button still opens
  its dropdown. The Selected group is announced as a group named "Selected".
  After the x, focus moves to the filter's button; after the in-dropdown
  Clear, the dropdown stays open and focus moves to its search box, or to its
  first item where the filter has no search. The Tags and Project search
  boxes now have accessible names ("Search tags", "Search projects").
- The five filters render through one shared dropdown component, so they
  cannot drift apart. The UI refinement mutation drill gains two controls:
  the Selected group drawn after the rest, and a filter's own clear reaching
  every filter.

### Lenses and per-lens navigation

- New `GET /principals/me/lenses` (`authenticated`): which dashboard sections
  the caller is offered. Every caller has the `member` lens; a request that
  would pass a `root` ceiling on a login session (the board session or the
  break-glass dashboard token) also has `admin`. A bearer credential never
  does, whatever it holds. The answer carries no `manager` key in this release.
- A lens grants nothing: it is recomputed per request, never stored or put in
  a token, read by no other route, and not audited. Every section it leads to
  keeps its own ceiling.
- The sidebar shows an **Administration** group to the admin lens only:
  Directory, Groups, People, Access and Advanced. People, Access and Advanced
  appear only when Settings would show them too. If the lens answer fails, the
  member sections are shown.
- New Directory page: Identity providers, directory sync health and the
  remote-group catalog, with *Use this group* (one step creates a bound group
  with its members). New Groups page: every group, its members, its directory
  binding and the featured switch. Both have empty states for a deployment
  with no Identity provider and no groups yet. Every request is still decided
  by its route.
- No MCP tool reads the lens.

### The Map's list beside the map, linked hover, one edge per relationship

- New toolbar control "Map and list": the list opens below the map instead of
  replacing it, divided by a separator. Drag the separator, or focus it and use
  ArrowUp/ArrowDown (PageUp/PageDown for larger steps, Home/End for the
  smallest and largest list), to trade map area for list area. Neither pane can
  be made smaller than a floor (the list keeps 120px and the map 200px, both
  shrinking in proportion on a short screen). Whether the split is open and the
  list's height are remembered for the browser tab, like the Map's view; this
  is a screen preference, not layout: resizing changes only how much of the
  plane the canvas shows, and every card and area keeps its place.
  "Show as list" is unchanged and still replaces the map; leaving it returns to
  the split when the split was open.
- Hover linking in the split: pointing at or focusing a list row marks its card
  on the map with a ring in the map's hover colour, and pointing at or focusing
  a card on the map marks its list row, scrolling the list (never the page) to
  it when it is out of sight. A list hover re-renders nothing on the plane, and
  neither direction changes the chain selection; a card the selection dims is
  still marked.
- A relationship the Task graph read lists more than once (several `task`
  References between the same two Tasks) is drawn once. Every drawn edge has a
  key built from its kind and both ends as a tuple, so two edges can no longer
  share a React key or a route.
- The project ground beneath the phase areas is now pinned by tests: each
  project ground is painted first, contains its phases, overlaps no other
  project, and is the quieter fill with the heavier outline.

### The Access Explorer read model

- New read-only API, `GET /access-explorer/objects/{type}/{id}`,
  `/access-explorer/groups/{id}` and `/access-explorer/principals/{id}`
  (`principals:read`): who can do what on an object and why, an object's owner
  (person or Group), a Group's members with their tier and role, an Account's
  Connectors, and a Connector's own() cap, grants, profiles and warrants. Every
  action it states is the server's own authorization predicate evaluated now,
  with the arms that held; it grants and changes nothing.
- An object the caller cannot read answers `404`, as an absent one. Another
  principal's authority is shown to root only; anyone else sees ownership,
  Groups, membership and its own access (a login session also its own
  Connectors and Agents).
- New `GET /groups/{id}/members/{principalId}/access`: only what
  reaches one member through one Group, for root and the Group's live owners
  and managers on a login session; everyone else gets an empty answer.
- Nothing the Explorer shows goes beyond what the caller can already read.
  To a caller that may not see a principal's authority, the principal and its
  children are the `GET /principals` records, with that list's filter for
  hidden principals, so no bound Task, Warrant or hidden principal is named. A
  bound Task is shown only to a reader of it, warrant data only where the
  warrant registry shows it, and an Agent's verdict only where its authority
  may be seen. A steward of a disabled Group gets the same empty answer, and an
  owned object is listed only to a reader of it.
- The dashboard page and the owner selector come later; no MCP
  tool reads this family.

### A Task Brief conceals a Phase its caller cannot read

- A compiled Task Brief shows the Task's Phase name, goal and description only
  to a caller who may read that Phase, the same Phase read decision the Phase
  lists, the Map and a Warrant's linkage already apply. Before, a caller who
  held only the Task read a restricted Phase's name, goal and description
  through its Brief. Any other caller's Goals block now carries the Phase's
  `id` with `"restricted": true` and one fixed sentence saying the Task sits in
  a restricted Phase; a grant on the Phase is how that context is given.
- Covered: `POST /tasks/{id}/brief` (markdown and AGENTS.md), the MCP
  `relayhall_brief_compile` task altitude (both formats), the Agent-mint pack's
  Brief, and `POST /projects/{id}/brief` with a `taskId` (reading the Project
  proves nothing about a restricted Phase in it). The session and phase
  altitudes already carried nothing of an unreadable Phase.
- One resolver (`backend/src/utils/briefPhase.ts`) serves both altitudes. A
  Brief compiled with no actor conceals the Phase, and a failed read decision
  refuses the compile with `503 PHASE_LOOKUP_FAILED`, as a failed Phase read
  already did. An Agent bound to the Task keeps reading its Phase through its
  bound-task context, as `GET /phases/{id}` answers it.
- Tests: `listPointParity` measures every altitude and transport against
  `GET /phases/{id}` for the same caller (a Task-only Account, Connector and
  rule-holding Agent, a Project reader, and the Phase grantee, the bound Agent
  and root as controls); `charterPromptFailClosed` pins the three compiler
  outcomes; `project-task-inheritance-mutations.py` gains three controls (the
  decision ignored, and each altitude deciding as root). No migration.

### Task detail page redesign

- Presentation only: no backend change, no new request, and every control
  keeps its accessible name. The page keeps its shape, header on top and then
  Details | Work | Timeline, with one surface language: dashed frames are edit
  affordances, solid-hairline cards are list items, tinted blocks with a
  stripe are notes.
- Timeline: the Implementation sessions and Native verification panels share
  one "Sessions and verification" disclosure under the Timeline title, closed
  by default in every status, so the events lead the panel. An expanded system event
  reads in plain words ("Status: — → Todo", "Priority: Normal → High"); other
  metadata is a short key: value list. Notes and handovers show their own text
  as plain, inert text with a three-line preview, and no longer sit inside a
  quoted-content fence. System events are compact rows, the filter fits on one
  row and the audit caption moved to the end.
- The Timeline column can be resized from 1280px up, by dragging its edge or
  with the arrow, Home and End keys on the separator, and expanded to the full
  layout width (the button or Escape restores it). The width is remembered
  only in this browser.
- Account ownership moved into the Details rail's Advanced section. The Review
  banner follows the People list, Dates & counters is a two-column grid, rail
  frames are quieter and groups are separated by space.
- Lists in Description and Notes are indented inside the field's frame, as
  Definition of done already was.
- Subtasks: each subtask is a card with a state stripe, its state selector
  sits above the text so the text has the full width, review notes and stuck
  reasons sit on their own tinted block, row actions no longer leave gaps and
  show on hover, focus and touch, and the progress counts carry words for
  screen readers.
- Header: long titles wrap to two lines (three on narrow screens) with the full
  title as a tooltip; the title no longer opens with a focus box; controls are
  grouped State | Lifecycle | Utilities with the Arm and Claim reason on its own
  caption line; the duplicate narrow-screen Timeline button is gone.

### The Map fits what is shown

- Phase and project areas on the Map are sized to the cards currently shown
  and nothing else, in every organization. Turning "show archived" on and off
  again returns every card, area, Organic or Radial region and the archive
  core to the rectangle it had before, also when a live task depends on an
  archived one in its own phase (showing the archive moves that task a column
  right; hiding it moves the task back). It used to leave every phase grown,
  because the plane kept reserved geometry (lane heights, column widths, row
  heights, shelf depths, region homes) that only ever grew. A task that leaves
  gives its ground back: a phase keeps no empty column or row, and its
  remaining cards close up in the order they stood.
- A phase with no shown task is not displayed — a declared phase that holds
  no task yet, and a phase whose every task is archived while archived work
  is hidden. A project with nothing shown takes no ground.
- No layout geometry survives a reload. The Map no longer writes its layout
  record to the browser, never reads one, and removes every copy an earlier
  release stored (`relayhall_map_plane_anchors_v2` and its per-organization
  and v1 forms) when it loads, without reading it. The camera (the tab's view
  state) and the Reports display preference are unchanged.
- Within a session the Map keeps ORDER, not ground: lanes stack in the order
  they were first seen, phases keep their declared place in the flow, and
  every shown card keeps its place in its phase's sequence (fixed when it
  first appears), so a board update that does not change what is shown moves
  nothing, an edit to a task re-sorts nothing, and an arrival moves no card
  already standing in its phase. No coordinate is kept: each phase's lattice
  is rebuilt from that order and the dependencies shown now, which is what
  makes the archive round trip exact. Lanes no longer reserve headroom below
  their content. A finished phase that is declared first (shown by the
  archive, say) takes its declared place instead of trailing the lane.
- New toolbar control "Re-pack layout": discards the session's order
  for the current organization and lays the plane out afresh from what is
  shown now, then fits the view. Its accessible description says so.
- Organic and Radial fit what is shown like the others: every project region,
  phase cluster and the archive core are placed from what is shown, so the
  core is as big as the archive that is shown, and hiding archived work
  shrinks the core and the regions back exactly. They keep no home, cell or
  angle from one layout to the next, so a region moves when what is shown
  around it changes.
- The Map's density migration (which upgraded a layout record a released Map
  had stored) is removed with its membership read: no record is stored or
  read any more. No backend change; no migration.

### Group ownership: the hub class order, owner fields and feed fan-out

- The approvals hub decides the `group` class from the project's OWNER
  first: a project owned by a Group lists under that Group (`basis: owner`,
  shown as "Owned by …"), and a live Group grant is the fallback for a project
  with a person owner or none (`basis: grant`, "Shared with …"). `shared`,
  `private` and `board` are unchanged. Each item's `ownership` gains `basis`
  and `ownerKind`, and each listed Group its `basis`; the owning Group comes
  first. The decider view of `GET /approvals/:id` orders its project
  class the same way and gains `ownershipBasis`, `ownerKind` and
  `ownerDisplayName`.
- The Project record (`GET /projects/:id`, `GET /projects`) and the Task
  account-owner read (`GET /tasks/:id/account-owner`, for the effective owner)
  carry `ownerKind` (`human` or `group`) and `ownerDisplayName`, joined on the
  server, so a client names a Group owner without listing Group principals.
  The OpenAPI Project schema requires both fields.
- Feed: a content-free transition event (`*.acl_changed`, `*.deleted`) whose
  recorded owner is a Group reaches the Group's active members through the
  same membership fragment the owner arm uses; a disabled Group reaches
  nobody. The owner-change socket hint after a Project transfer reaches the
  active members of a Group that owned or now owns it.
- The bell's "My work" counts a Task owned by a Group only for that Group's
  managers and owners (the edit tier); a plain member finds it under
  "Everything I can see".
- The skill owner column was already delivered by
  migration 162; no code changes for it. Its missing control
  is added: the tier drill for a Group-owned Skill (a member reads and uses,
  a manager or owner-role holder writes and submits, nobody publishes, a
  non-member gets nothing, a viewer manager never writes). No migration.

### Route census carries a nested router's prefix

- The protected route census (`utils/routeFamilies`) now composes a nested
  router's own mount prefix into every family it contributes, at any depth:
  a sub-router mounted at `/otlp/v1` inside `/telemetry` is censused as
  `POST /telemetry/otlp/v1/traces`, exactly as the same route mounted flat.
  It used to be censused without the prefix — a path the app does not serve,
  which resolved to root and made the Access-surface census refuse the boot.
- The prefix is decoded from the compiled Express layer and accepted only if
  Express's own path compiler recompiles it to the identical pattern; plain
  segments, parameters and optional parameters are carried. A nested router
  mounted at a RegExp, an array of paths or any other prefix that cannot be
  proved is named as an Access-surface census finding (the boot refuses with
  that sentence), never guessed or skipped.
- No change to today's tree: none of the 45 protected registrations contains
  a nested router, and the derived family set is identical (398 families).

### Identities: open an identity and change its role there

- Every row on the Identities page opens the identity's own page
  (`/settings/principals?identity=<id>`, inside the same guarded settings
  entry). It shows, read-only, the directory facts (kind, role with its
  catalogue entry, status, the identity it belongs to, harness, provenance,
  last seen, id), the Connectors or Agents under it with their credentials,
  scopes, transport and state, its own credentials, the grant rows that name
  it, the Warrants it holds and the newest ten audit rows about it or by it,
  with a link into the filtered audit log.
- Every fact is read through an existing route (`GET /principals`,
  `GET /principals/{id}/credentials`, `GET /principals/{id}/grants`,
  `GET /warrants`, `GET /audit`); a refused read says so in its own section.
  There is no single-identity read, and a principal's creation time, a
  service's purpose and Group- or profile-derived authority have no read here,
  so the page does not show them.
- For an administrator the role change is an action on that page: the same
  targets, the same confirmation with the role catalogue entry and the same
  `POST /principals/{id}/role` as the Access manager's Roles section, which
  stays the bulk view. Both now share one implementation, which asks for a
  step-up through the existing dialog only if the board answers with the
  step-up challenge for that identity (it does not today). No backend change;
  no migration.

### OTLP/gRPC receivers

- The OTLP receivers now also speak OTLP/gRPC: the standard
  `TraceService`, `LogsService` and `MetricsService` `Export` methods
  (`opentelemetry.proto.collector.*.v1`) on a second listener,
  `RELAYHALL_OTLP_GRPC_PORT` (unset: off; not a port: the boot refuses). It
  binds after the Access-surface census and dispatches each request message
  in process through the production telemetry router to the OTLP/HTTP
  handler, so the translations, envelopes, store and dedupe identity are the
  same — the same export over either transport stores byte-identical rows.
- Authentication is the call metadata `authorization: Bearer rh_…` through
  the same acceptance code as REST and MCP (principal credentials only; no new
  credential kind), behind the shared authorization ceiling. Size and rate
  limits are the HTTP receivers' (4 MiB after decompression, 1000 records,
  one receiver budget per signal per principal across both transports, the
  API-wide per-source limiter). Refusals are gRPC statuses with OTLP's
  partial-success rules, `RetryInfo` on retryable throttling and outages, and
  the accepted-version advertisement in trailers; an unknown OTLP version or
  signal is counted on the Connector's new `otlp-grpc` adapter-health row.
- `GET /telemetry/discovery`: `surfaces.otlp.grpc` is now an object
  (`enabled`, `methods`, `maxBytes`, `maxRecords`, `compression`) instead of
  `false`.
- Compose: the base file forwards `RELAYHALL_OTLP_GRPC_PORT` empty-safe and
  publishes nothing new; the opt-in overlay `docker-compose.otlp-grpc.yml`
  turns the receiver on at container port 4317 and publishes it on loopback by
  default. No migration; no runtime dependency (the server is Node's `http2`
  module; `@grpc/grpc-js` is a pinned development dependency, the suites'
  real gRPC client).

### Access manager: every role explained from one catalogue

- New read-only route `GET /principals/roles` (`principals:read`) serves the
  role catalogue: for each of the nine Account roles, a one-line purpose, the
  identity kinds it is meant for, and its scope ceiling as derived from the
  role-to-scope mapping (what it may reach, what it never reaches, which roles
  share its ceiling), whether it is elevated, and which administrator roles may
  assign it. Only the purpose and the kinds are written by hand; a role without
  a description fails the build (type check and suite).
- The dashboard renders the same entry under every role selector: the Access
  manager's Roles section (the role list and the chosen role), a new
  confirmation before a role change, and Create identity. Create identity now
  offers the catalogue roles meant for the chosen kind that the session may
  assign, so an elevated role is never offered for a service. The
  hand-written role descriptions in the dashboard are gone.
- `docs/roles.md` is generated from the catalogue
  (`npm --prefix backend run docs:roles`) and a backend suite fails when the
  page, or the dashboard tests' copy of the catalogue, differs from it.
  `docs/authorization.md` links it instead of keeping its own table.
- The Identities page and `docs/principals.md` say when to use Create identity
  and when to use My connections; the Agent choice points to My connections for
  your own agents. No behaviour change there.

### Plugin availability and host-stored plugin settings

- Administrators set each installed `rh.plugin/1` plugin to `required`,
  `default_on` (the default, today's behaviour), `available` or `disabled`
  in Settings > Plugin settings, with no restart. Availability only narrows
  what the installation file already allows: it is ANDed into the bridge, the
  registry, `GET /plugins/:name` and the proxy (reads and writes), and an
  explicit capability grant never bypasses it. Each person turns `default_on`
  and `available` plugins on or off for themselves under My plugins.
- A plugin may declare `ui.settings_schema` (closed type set, at most 64
  settings, `deployment`, `account` or `account_overridable` scope,
  `deliver: backend` for values that never reach the browser). The host
  stores, validates, renders and resolves them (the person's own value, then
  the administrators' value, then the default; administrators may lock a key),
  delivers them in the bridge (`availability`, `settings`) and to the plugin
  backend through `GET /plugin-host/:name/settings/effective`, confined by a
  `jti` the core now adds to every plugin assertion. Credential-shaped values
  are refused; the host stores no secrets. Saving My plugins keeps a person's
  own `deliver: backend` value, which their own read never shows; "Remove my
  saved value" (a key sent as `null`) clears it.
- New routes `/plugin-host/choices`, `/plugin-host/:name/choice`,
  `/plugin-host/:name/settings` and `/settings/account`, and `/plugin-admin`
  (an admin or operator login session, a step-up per write, root bearers
  refused). Every PUT needs `If-Match`; every write honours `Idempotency-Key`
  and is audited without values. Not exposed over MCP.
- Migration 166 adds `plugin_policies`, `plugin_settings` (one deployment row
  per plugin) and `plugin_account_choices`, and the five retry operations.
- At load, an invalid settings schema refuses the plugin
  (`PLUGIN_SETTINGS_SCHEMA_INVALID`), two installations sharing an assertion
  key name or value are both refused (`PLUGIN_ASSERTION_KEY_SHARED`), and an
  invalid installation name is refused on its own log line while the others
  still load.

### Map: Reports display, Collapsed or Expanded

- The Map's toolbar gains "Reports: Collapsed | Expanded" beside
  Horizontal | Vertical. The choice is the signed-in user's own preference,
  stored with the Theme (`GET`/`PUT /preferences`, new field
  `mapReportsMode`), so it is remembered across reloads and devices.
- Collapsed (the default) draws ONE "Reports · N" node per task in place of
  its individual Report nodes. N is drawn at every zoom its task is drawn at;
  above ten Reports the node takes the warning tint. Hovering or focusing it
  previews the five newest Report titles; activating it opens the task, where
  every Report is listed. A task with no readable Report has no node.
- Expanded draws every Report node inside a report area in the Report colour
  family, sized by the task's Report count, with the task card beside it.
  Zoomed out, the area shows the count. The Report nodes and their area stay
  drawn while panning with the task card off-screen.
- N and the area count only the Reports the viewer may read: they are counted
  from the Map's graph read, which the server narrows Report by Report.
- Migration 165 adds `principal_preferences.map_reports_mode` (`collapsed` or
  `expanded`, default `collapsed`). No other table changes.
- A real-PostgreSQL suite (`npm run test:map-reports`, in the full tier)
  proves the per-Account counts with two Accounts against each Account's
  Report point reads, and the stored per-principal mode.

### Plugin settings say per entry whether your Account can change them

- `GET /api/plugins` adds `readOnly: boolean` to every listed settings entry of
  an installed `rh.plugin/1` plugin, computed per request from the compiled
  proxy rules: an entry is writable only when a POST, PUT, PATCH or DELETE
  request to its own path selects (with the proxy's precedence) a rule whose
  non-view capability the Account holds explicitly, and the caller has
  `services:write` or `root`. The deployment view default never makes an entry
  writable, and a manifest-supplied `readOnly` is replaced.
- The Settings hub (`/settings/plugins`) states for each entry, in the list and
  on its page, whether this Account can change it, instead of only describing
  the plugin's connection as a whole. Responses without the flag keep the
  previous plugin-level wording.
- A refused plugin installation now names its reason in the backend log with a
  fixed code (`[PluginLoader] plugin load failed reason=PLUGIN_MIN_VERSION_UNSATISFIED`,
  `PLUGIN_MIN_VERSION_MALFORMED`, `PLUGIN_ALLOW_PATH_NOT_CANONICAL`, …;
  `PLUGIN_LOAD_UNCLASSIFIED` for other load failures). The line never carries
  the refusal text or manifest values.
- New tests pin the host proxy's handling of an upstream error or idle timeout
  after headers, each of the two upstream-abort listeners separately, and a
  `Range` request without `If-Range`. The full-tier
  `scripts/plugin-view-default-mutations.py` gains an eighth control: the
  per-entry flag must never consult the view default.
- `docs/contracts/plugin-host-v1.md` documents the flag, the refusal reason
  codes and frame sizing: full-page plugin frames fill their route, and a
  received `iframeResize` height is honoured by the sidebar widget only.

### OTLP/HTTP receivers with GenAI, OpenInference and Claude Code translation

- `POST /telemetry/otlp/v1/{traces,logs,metrics}` accepts OTLP/HTTP in
  protobuf and JSON from a Connector credential with `telemetry:write`, and
  stores every translated record through the same validator, Tier-0 policy,
  raw store, quarantine and dedupe as the native endpoints.
- Three translations: Claude Code's log events (model calls with exact tokens,
  cost and duration, tool calls, errors, turns, tool decisions, connection
  health), OpenInference spans, and GenAI semantic-convention spans plus the
  delta token-usage histogram. Claude Code's spans and metric points are
  refused by name so no request is counted twice; anything untranslatable is
  refused by name and counted.
- Measurements are stored exactly or the record is refused by name; a
  translated record is keyed on a digest of the record as stored, so a replayed
  export stores nothing new and a value the translation drops cannot change an
  identity; dropped attributes are the decoder's raw count minus what was
  stored.
- Unknown OTLP versions and signals are refused with the accepted-version
  advertisement; `GET /telemetry/discovery` returns it up front; OTLP and native
  requests are counted on the Connector's adapter-health rows
  (`/sessions/pipeline-health`), unknown versions and majors included.
- Migration 163 adds the `otlp_traces`, `otlp_logs` and `otlp_metrics` receiver
  limit surfaces, replacing migration 112's CHECK only when it matches exactly
  and raising otherwise.
- Validated against replayed captures from Claude Code (protobuf and JSON) and
  the OpenTelemetry Python SDK; a real-PostgreSQL suite
  (`npm run test:telemetry-otlp`) and the migration drill
  (`npm run test:migrations:telemetry-otlp-surfaces`) run in the full tier.
  The OTLP/gRPC receiver follows (see "OTLP/gRPC receivers" above).

### Every step-up asks the board which proof applies, and never offers a password alone by default

- The step-up dialog ("Confirm it's you") showed its Password form until the
  board answered which proofs the Account can give, and kept it whenever that
  answer did not arrive. An Identity-provider-only Account could therefore be
  asked for a password it does not have: on a second step-up on the same
  Access manager page without a reload, single sign-on was not offered.
- Every binding the dialog is handed is now a fresh question to
  `GET /auth/step-up/methods`, read past the browser cache. Nothing is offered
  until it answers ("Checking how your account confirms it is you").
- When that read fails (a refused, rate-limited or unreadable answer, or no
  answer within ten seconds) the dialog says so, offers "Check again", and
  offers the proofs the `403 STEP_UP_REQUIRED` challenge named for that act
  (its `methods` member), or both proofs when there is no challenge. The board
  still decides which proof it accepts.
- A mounted dialog handed a new action or target carries nothing from the
  previous one: no refusal, reuse count, pending re-authentication or typed
  password. No server, API or migration change.

### MCP tools add, reorder and rename Subtasks

- `relayhall_subtask_create` adds one Subtask to a Task at a 1-based
  `position` (default: append) with an optional initial `status` (default
  `empty`, one of the six states `relayhall_subtask_set` accepts) and returns
  its new stable `subtaskId`. `relayhall_subtask_reorder` takes every current
  Subtask id exactly once and changes no id, state or text; any other list is
  refused with `SUBTASK_ORDER_MISMATCH` and nothing moves.
  `relayhall_subtask_update_text` replaces one Subtask's text by stable id, as
  the dashboard's Subtask edit does. Each requires an `idempotencyKey`; an
  exact retry returns the original receipt.
- REST gains the routes they call, in the stable-id Subtask family:
  `POST /tasks/{id}/subtasks`, `POST /tasks/{id}/subtasks/reorder` and
  `PATCH /tasks/{id}/subtasks/by-id/{subtaskId}/text`, documented in
  `docs/api.md` and `/openapi.json`. Their authority is exactly the Subtask
  status verb's (`tasks:write` and Task `write`), and a state other than
  `empty` on create meets the rule the status verb applies from `empty`. Each
  emits one `task.updated` event and records the same owner or appointed Main
  connector disposition.
- The CLI gains `add-subtask`, `reorder-subtasks` and `rename-subtask`.
- Migration 164 adds the three retry operations (`task.subtask.create`,
  `task.subtask.reorder`, `task.subtask.text`) to the retry contract's closed
  operation set. No table or column changes.
- A real-PostgreSQL suite drives the tools through the MCP route and the
  router (`npm run test:subtask-structure`, in the full tier): stable ids and
  positions, permutation-only reorder, retry receipts, the state rule, one
  feed event per write, and refusal exactly where `relayhall_subtask_set` is
  refused.

### `relayhall_lease_claim` takes the claim route's fields

- The MCP tool sent only `leaseSeconds` to `POST /tasks/orchestration/{id}/claim`,
  which requires `snapshotUpdatedAt`, `harness` and `resourceKey`, so no call
  through it could take a Lease. Its schema now carries those three fields,
  and `leaseSeconds` reaches the route as `ttlSeconds` instead of being
  dropped. An exact retry says it returned the held Lease (`acquired=false`).
- Who may claim is unchanged: the route still refuses an identity whose
  Task-lifecycle role is `agent`, and the Task's own Verifier. The tool
  description and `docs/mcp.md` now state the set it admits: a principal whose
  Task-lifecycle role is `reviewer`, `qa` or `orchestrator`. Over MCP that is a
  Connector or Agent an administrator gave the `reviewer` or `qa` role, or one
  with no role whose handle the legacy handle mapping resolves to either; a
  Connector or Agent with neither resolves to `agent` and is refused with `403`.
- A `leaseSeconds` that is not a whole number of at least 1 is refused by the
  tool with `LEASE_SECONDS_INVALID` before the board is called.
- A real-PostgreSQL suite drives the tool through the MCP route
  (`npm run test:mcp-lease-claim`, in the full tier): claim, exact retry,
  renew and release for admitted Connectors, a claim by a `reviewer`-role
  Agent, and each refusal by name, a role-less Connector and Agent included.
  No migration; no route changed.

### The MCP action log suite removes the credential-shaped retry record it wrote

- The live action-log suite sends a credential-shaped marker through a
  keyed `relayhall_task_stream_append`, and the retry contract keeps that
  answer for a day. The full tier runs the retry-contract suite later on the
  same job database, so its scan for credential material found the
  marker and went red. The suite now deletes exactly the retry records its own
  marker calls created, by scope, operation and key, and fails if any record
  still carries the marker. Neither assertion changed; test-only, no
  migration.

### CLI parity with the REST and MCP contract

- New verbs, each composing the route its MCP tool composes: `task-stream`,
  `task-timeline`, `task-graph`, `task-success-criteria`, `task-arm`,
  `task-park`, `task-release`, `task-recover`, `lease claim|renew|release`,
  `bulk-archive`, `session-brief`, `warrants`,
  `access-request preview|file|status|withdraw|collect`, `native-execution`,
  `native-review`, `knowledge propose|preview|commit`,
  `service review-requests`, `credential reveal` and
  `principal remediation-queue`.
- Write verbs take `--idempotency-key` (16-128 characters) and send it as the
  `Idempotency-Key` header: `create`, `update`, `move`, `task-append`,
  `task-reference add`, `report create`, `project create`, `phase create` and
  `project resource add-*`; `task-arm`, `task-park` and `knowledge commit`
  require it.
- `move --notes` appends the reason as an attributed Task note
  (`POST /tasks/{id}/notes`) before the status change, as `relayhall_task_move`
  does; it used to send `notes` on the PATCH, which replaced the Task's notes.
- `create`/`update` take `--warrant` and `--role-grant-expires-at`
  (`--role-grant-zone` for a local wall clock). `list` takes `--tag`, `--query`
  and `--include-archived`; `report list|search` page with `--offset` and
  filter by `--status`, `--updated-since`, `--sort` and `--order`;
  `task-append` takes `--referenced-entry`; `task-reference add` takes
  `--metadata`.
- A refused call prints the board's stable refusal code after the message.
- `--project` on `create`, `update` and `list` accepts a Project id as well as
  a name, as the route does (found by the live drill).
- `native-generation` and `finish --native-generation-file` no longer fail
  with a missing `Path` import.
- `identity-provider create|update --scim-heartbeat-interval-hours` (`none`
  clears it) and `identity-provider list` renders the interval.
- The embedded self-test (`relayhall --test`) checks the subtask icon table it
  documents (review is the yellow marker) and runs in the CLI suite.
  `docs/cli.md` maps every verb to its route and tool. No server change, no
  migration.

### Truthful task activity on the board and Task details

- Task cards and Task details show one activity badge: *Active*, *Idle*,
  *Stale*, *Unknown* or *Unavailable*, with the time of the last actual
  observation when there is one. It comes only from task-attributed telemetry
  frames; the lifecycle status, a claim, a planned model or a scheduled
  heartbeat never present a Task as running. The card's former *Running* /
  *Idle* / *Waiting for Input* session label, which was derived from the
  lifecycle, is gone.
- `GET /tasks/activity?ids=` reads up to 100 Tasks in one bounded request,
  authorized per Task by the shared read predicate; ids the caller may not
  read are omitted. The board reads its visible cards (the open column at
  narrow width) in one batch every 30 seconds, Task details its one Task;
  both pause in a hidden tab, discard obsolete or timed-out reads (20 s) and
  clear on a change of viewer, assignment or access. Freshness counts down on
  the browser's monotonic clock, so an active badge turns stale on time even
  while a refresh hangs.
- A frame with a `taskId` (posted to `POST /telemetry/frames`, or the MCP
  server's Task link) counts as task activity only when it comes from the
  Task's current Assignee, on an in-progress Task, and from the assigned
  connector Service's principal when one is named; the receiver stamps it with
  the assignment epoch, so a reassignment retires earlier observations. What
  the receiver accepts is unchanged.
- Task details hide cached content and activity when a background re-read is
  refused (401, 403, 404), and show them again when read access returns.
- The full tier runs the live suite (`npm run test:task-activity`) and a
  six-control mutation drill (`scripts/task-activity-mutations.py`).

### A finish dry run answers what the finish answers

- `POST /tasks/{id}/finish` with `dryRun: true`, and `relayhall_task_finish`
  with it, used to answer valid after checking only the request's shape, so
  the assigned Verifier, a principal with no Task role, a Task that was not In
  Progress and a Task with an open Subtask were told "valid" while the same
  real call was refused. The dry run now takes the same Task lock and makes
  every refusal the real finish makes, in the same order - including an
  unlinkable or foreign Task Report, an oversized Handover that would be
  quarantined, and the native-generation gate (which gains a dry-run mode that
  reads its own deadline predicate instead of writing) - and then rolls back.
  The real finish is unchanged.
- The MCP answer to a dry run says it is one and that nothing moved; it no
  longer prints "finished to Review".
- Finish takes no idempotency key, so a dry run reserves none; after a finish
  a dry run is refused `TASK_NOT_FINISHABLE` exactly as a retry is.
- New real-PostgreSQL suite `npm run test:finish-dryrun-parity`, run by the
  full tier: every case pairs the dry run with the real call for the same
  actor and state, through REST and MCP, and proves the dry run wrote nothing.
  The OpenAPI summary for finish now names the dry run's parity and corrects
  its 403 line (the Verifier may never finish). No migration.

### Universal change requests: the identity targets

- Eight more change-request target types file on both doors and apply at
  decide with the decider as the standing principal: `identity.role` (through
  the role-change seam the direct act now shares; an ordinary user asks for
  its own Account's role, up to an editor-class role; an elevated role only
  from an `admin` decider), `identity.create` and `identity.status` (a root
  session decides), `credential.revoke` of another principal's credential,
  and `warrant.create`, `warrant.edit`, `warrant.revoke` and
  `warrant.resume`. The principal a change is about, a revoked credential's
  holder and a warrant's holder never decide it, nor an Account above them.
- One account-status seam for both doors: `PATCH /principals/{id}` with
  `status: disabled` now also revokes the principal's stored login sessions
  and lapses the pending requests naming it as grantee, in the same
  transaction (a declared tightening of the reversible disable).
- MCP: `relayhall_access_request` names the identity targets; the registry's
  path ban gains `/warrants` (the read tool keeps `/delegation/warrants`).
- A new full-tier live suite (`npm run test:change-request-targets`) and its
  mutation drill (`scripts/change-request-target-mutations.py`).

### Skills have an owner, and drafts show to their owner

- Migration 162 adds `skills.owner_principal_id`: a person Account
  or a Group principal, refused by a trigger for any other kind. It assigns the
  first owners by an explicit list of Skill ids (27 imported drafts to the
  Account they belong to, every other Skill to the first Account), only where
  those Accounts exist; elsewhere every Skill stays unowned.
- A new Skill is owned by the creating chain's person Account, so its author can
  draft Versions, submit and revise through the owner rule. Group owners get the
  Group tiers (members read and use, live owners and managers edit).
  Publication is unchanged: `skills:admin`, human-only, never the Version's
  creator (`INDEPENDENT_REVIEW_REQUIRED`).
- `GET /skills`, the Skill reads by id, the MCP `relayhall_skill_list` /
  `relayhall_skill_get` and the bootstrap's inline index show a Skill's drafts
  only to its owner, members of an owning Group, while it is unowned, and to
  registry administrators for the review queue; `GET /skills?owner=all` (root or
  `skills:admin`) lists every owner's drafts. The session brief's skill index
  adds `yourDrafts`. Every Skill carries `owner_principal_id`, `owner_kind` and
  `owner_display_name`.
- `PUT /skills/{id}/owner` assigns the owner (`skills:admin`, revision-bound,
  audited `skill.owner.change`); a move involving a Group is a Group-ownership
  act (login session, root or administrator, step-up). CLI `relayhall
  skill owner` and `skill list --all-owners`; the dashboard's Skill modal shows
  the owner and, for administrators, an Owner panel and an "Every owner's
  drafts" view. Deleting a Group that owns Skills is refused
  (`GROUP_OWNS_OBJECTS`, `owned.skills`).
- A real-PostgreSQL suite (`npm run test:skill-ownership`, full tier) proves it
  with two Accounts.

### Universal change requests: the surfaces for the first use

- `relayhall_access_request` files a change over MCP (`kind: "change"`, with
  `targetType`, `targetId`, `change`, `granteePrincipalId` and `granteeType`)
  and answers "what may I request here" with `action: "preview"`, which writes
  nothing and stays behind the bootstrap gate. `status` lists every kind, the
  caller's agent-mint requests included, with `kind` and `status` filters. No
  tool, noun or path is added; deciding stays a login session's act, and the
  registry composes no `/approvals` path (now a pinned ban).
- `GET /delegation/access-requests?kind=agent-mint` lists the caller's own mint
  requests with their task and scopes; without `kind` the list is unchanged.
- The notification history no longer names the decider to the requester: on
  an approval row of an item the viewer (or an identity under it) filed,
  `actorHandle` is set only for the viewer's own acts, for every kind.
- The dashboard: a change request on the approvals hub renders a generic
  decide form by its target type, with a *Before and after* region (the field
  table and, for a decider, the relationship table with its summary) and the
  narrowing controls of its type (an all-of-type grant row narrows to exact
  ids); one step-up sends only what was narrowed. A grant.edit or
  grant.revoke change is decided by a root session only, as the MCP tool
  description and docs/mcp.md now say.
  "Request a change" on a Project's *Access & capabilities* tab and on the
  Knowledge page files from what the preview admits; from the Knowledge page
  each ticked Project is previewed and a refused one is named before filing.
  *My requests*, a new tab of the notification centre, lists the session's
  own change requests with their field diff and withdraws a pending one.
- Documentation and comments made true: the kinds the
  queue, the hub and the bearer list filter by; the hub's status words apart
  from the list's; the deny summary; MCP filing needs no `principals:read`;
  the Project owner column written at creation; the quota shared by every
  kind; the restricted-access ledger no route reads; an Account-wide session
  revocation no route reaches yet. No migration.
- Deferred to a later release, with the change revert sweep: the
  decide-time lifetime choice (keep, until a task ends, or until a date) and
  the MCP filing's `lifetime` field. This release's decision offers an approved
  expiry date only, and the server derives a filed lifetime from
  `change.expiresAt`.

### Plugins: a deployment view default for every Account

- An installed plugin's `access` block in `relayhall.plugins.json` takes an
  optional `default`: absent, `[]` or exactly `["view"]`. With `["view"]` every
  active Account sees the plugin: the registry lists it, its `view` settings
  entries show, the host bridge serves it, and GET/HEAD requests behind a
  `view` allow rule pass the host proxy, with the assertion naming the
  caller's own Account.
- The default grants `view` only. Every other capability (such as `generate`
  or `manage`), every settings entry behind one, and every write through the
  host proxy still need that capability in the Account's own `accounts` entry;
  the proxy's write path and `hostProxyAccess.writeCapable` read the explicit
  entries alone. A request without an active Account gets nothing.
- Any other `default` value (another capability, a string, a duplicate) refuses
  that installation at load, so it is not served. The per-Account list keeps
  working: it adds capabilities to the default, and without a default it is
  exact as before.
- `docs/plugin-development.md` documents the block and
  `relayhall.plugins.example.json` carries a disabled example entry. A new
  full-tier drill, `scripts/plugin-view-default-mutations.py`, holds seven
  controls, each red at exactly its declared tests. No migration.

### The per-session MCP action log

- Every admitted MCP tool call made inside a live MCP-derived session is
  recorded in that session's action log: the tool, the one object it named (a
  Task, Report, Phase, Project or Skill id taken only from that tool's
  allowlisted argument), ok or error with one closed error code, the handler's
  duration and the time. Arguments, error messages and results are never
  recorded; the new table `mcp_action_log` (migration 161) has no column that
  could hold them.
- The Agent sessions page shows the log in an `mcp` session's expanded
  timeline under "MCP tool calls", with an empty state and the statement that
  REST and CLI calls are not shown. It rides the session's existing point read
  (`actions`, `actionsTruncated`) and is visible exactly to the session's
  readers; no route, scope or visibility rule was added.
- The write never fails or slows the tool: it is fire-and-forget after the
  tool answered, bounded to eight outstanding writes with a two-second query
  timeout, and a failure logs a secret-free warning only.
- Retention: swept hourly with a receipt as class `mcp_action_log` at the
  telemetry event bound (90 days by default).
- An MCP tool error raised from a board refusal now carries the board's HTTP
  status as a structured field, which the log maps to its closed code; the
  error text a client reads is unchanged.

### The grant and credential request drill says when a run measured nothing

- The full-tier step "Grant and credential request mutation controls" printed
  `MISS <control> -> []` for the ALREADY_HELD control on 1.0.0-beta.51.
  The same control on the same commit reddens exactly its three declared tests
  whenever its suite runs (the credential-request ALREADY_HELD refusal is
  unchanged), and that line is also what the drill printed when the suite
  reported no tests at all: a compile error or a killed test process read as
  "no test reddened".
- `scripts/access-request-mutations.py` now gives each run the three verdicts
  the mint-ceiling drill already gives: RED, MISS (every test ran
  and the failed set is wrong, with the count) or INCONCLUSIVE (the suite never
  reached its assertions: no JSON, other tests than the baseline's, a timeout,
  a compile error, an unloaded suite, an unreachable database or a thrown
  error, naming the exit status or the signal). INCONCLUSIVE still fails the
  step (exit status 3). What counts as RED is unchanged, and no control,
  anchor or declared test changed.
- No migration, no API shape change, no workflow change.

### Plugin bridge board metrics: queue and throughput for the caller's Account

- `GET /plugin-host/{name}/bridge` gains an additive `boardMetrics` field
  (`rh.plugin.board-metrics/1`) for `telemetry.sessions` plugins: the core's
  own count of the caller's Account's board work. `queue` (jobs) is its armed
  `todo` Tasks; `throughput` is its `handover.finish` handbacks in the
  rolling hour: `throughput.count` is the number of handbacks in that hour
  (the figure to show as handbacks per hour), and `value` is the same rate
  in jobs/minute (`count / 60`, 3600 s window) for parity with
  `rh.plugin.metrics/1`.
  A Task is the Account's by its effective Account owner; nothing is global.
- Each reported metric carries `observedAt` and `stale` (90 seconds). What
  cannot be computed is `status: "unknown"` with `value: null` and a reason
  (`unavailable`, or `caller-reach` for a caller without `tasks:read` or a
  Connector or Agent whose object reach is narrower than its Account), never 0.
- `metrics`, `metricsSources` and the rest of `rh.plugin.bridge/1` are
  unchanged; no migration. The definitions are in
  `docs/contracts/plugin-host-v1.md`. A live suite (`npm run test:board-metrics`)
  and an eight-control mutation drill (`scripts/board-metrics-mutations.py`)
  join the full tier.

### Native verification session privacy: the live matrix and its mutation controls

- Tests only, no source change: `npm run test:native-review` now reads the session privacy matrix through REST and MCP as current principals (an allowed, a scope-denied and a foreign reader; scope narrowed after an available read; expired links; a private Task read by a revocable grant), and `scripts/native-review-privacy-mutations.py` (full tier) proves three controls red at their declared tests: the link expiry evaluated before the restriction, the native triple on a restricted session, and a count on it.

### Universal change requests: standing, deciders and the hub

- A person files a change request as its own Account on a new session door,
  `POST /approvals/requests`, and withdraws it with `POST /approvals/{id}/withdraw`;
  the bearer door is unchanged. Migration 159 adds these routes and the two
  previews to the Access manager surface's route families; nothing else in the
  schema changes.
- Standing to ask is computed live. Beside root and administrator sessions, the
  owner of EVERY object a request names (a Project's person owner, a Task's own
  account owner, a Report's account owner or author, a Group owner or manager)
  may ask for any Account or Group; a write grant, a role or visibility confers
  no such standing (`REQUEST_STANDING_NONE`), and a set spanning owners is
  `TARGET_OUT_OF_SCOPE` with a hint to file one request per Project. A
  Connector or Agent is cut to its own credential: a root or administrator
  Account's Connector names another grantee only for rows its own authority
  covers (`OWN_CAP_EXCEEDED`).
- "What may I request here": `GET /approvals/requests/preview` and
  `GET /delegation/access-requests/preview` answer what is requestable on an
  object, for whom, within what bound and decided by which standing, and write
  nothing: no audit row of any action, approval, approval event or quota count.
- Who decides is one ordered predicate: a login session; a live, non-legacy
  Account (now for every kind: `DECIDER_NO_LONGER_ADMITTED`); no
  self-approval; root, an administrator session (a root session alone for grant
  edits and revocations), or the owner of every object the request names
  (`owner`, `group-owner`, or `group-manager` for grant rows only); one step-up,
  which the applying executor re-checks before it writes anything.
- The approvals hub shows the owner of a request's objects that request (and
  its notification), and 404-conceals it from everyone else; a request
  spanning two owners is visible to neither. Each item says who decides it,
  whether this session may, and why not when it may not, in the decide route's
  own order: a session no longer live and the request's own requester are told
  `decidable: false` with the code the decide answers
  (`DECIDER_NO_LONGER_ADMITTED`, `SELF_DECISION_REFUSED`), for every kind.
- Every decision shows its decider and stores a before/after view: the field
  diff, the relationship edges added, removed or kept, and a one-line summary;
  the hub computes the same for the older kinds. A credential scope change also
  shows what it reaches: the Connector's effective scopes before and after, and
  each live Agent under it, read by the same projection as an edit request's
  decision; a new credential shows what it could exercise, as a credential
  request's decision does.
- The requester reads its own request with the field diff only: no
  relationship edges, no decider id or standing, and no decision metadata in
  its events, on `GET /approvals/{id}`, its queue row and its hub item alike,
  as on the bearer status read.

### The full tier is routed to a runner labelled `relayhall-full`

- All nine jobs of `ci-full.yml` (both forge copies, byte-identical) now declare
  `runs-on: relayhall-full` instead of `ubuntu-latest`, so the full tier runs only
  on the runner that carries that label. The fast tier (`ci.yml`) is unchanged and
  stays on `ubuntu-latest`.
- `docs/ci.md` says what a fork without such a runner does: label one runner or
  revert the line.
- No migration, no API shape change, no file added.

### Universal change requests: the model and the first targets

- A new Approval kind, `change` (migration 158), asks for
  ONE change for any Account or Group the filer may name, through a typed
  target and one before/requested spec; the four older kinds, their routes,
  tools and checks are unchanged. Each object of a request is one row of
  `approval_change_objects`, carrying the owner value the evaluator reads and
  the one-pending-request key.
- Filed on the bearer door (`POST /delegation/access-requests`, `kind:
  "change"`) for `grant.rows` (an Account or a Group), `grant.edit`,
  `grant.revoke`, `credential.scopes` on any Connector credential in reach,
  `credential.issue` for another existing Connector (collected by that
  Connector's own credential), `knowledge.compartment` and
  `knowledge.shared_writer`. Every other target is refused by name, naming
  the work that builds it or the rule that keeps it out.
- Every object a filing names is read through the filer's own live authority,
  and one it cannot read is answered exactly as an absent one
  (`TARGET_NOT_FOUND`, or `GRANTEE_NOT_FOUND` for a grantee); outside its own
  Account subtree a filer needs `principals:read` to name an Account, Group,
  Connector or credential. `grant.rows` files on an object the filer cannot
  read exactly as on an absent one and discloses nothing about it.
- Decided on `/approvals` with ONE step-up by root or an administrator login
  session (a root session alone for grant edits and revocations), narrowed
  only, never by the requester's Account or a principal the change names
  (`SELF_DECISION_REFUSED`); a target that changed after filing lapses the
  request (`EDIT_STALE`). The decision applies the change through the existing
  executor and stamps `applied_at`; a revocation's `grant.revoke` audit row
  carries the decision (approval, decider standing, step-up, before, after and
  the requester chain).
- The lifecycle exporter now reads Project compartment grants and personal
  consents from core tables. Its first generation carries the configuration's
  rows over and publishes only if the result equals the configuration
  byte for byte, recorded as `knowledge.lifecycle.import`; approved knowledge
  changes are stamped `approval.applied` by the generation that first carries
  them.
- New full-tier step: `npm run test:change-requests` and
  `scripts/change-request-mutations.py` (eleven controls).

### A first knowledge search answers rows inside the caller's budget, and a deadline says whose it was

- A v2 knowledge source was never told how long the core would wait, so the
  knowledge source cut every first search for a new text at its own 2.5 s
  store deadline (inside a fixed 3 s) while its broker needed about 6 s:
  `partial`/`deadline` with no rows even at `timeoutMs` 8000, and only the
  repeat answered. The core now sends each v2 search `budget_ms`, the source's
  dial budget less a 300 ms return margin (`KNOWLEDGE_SOURCE_BUDGET_MARGIN_MS`).
- A source may name the budget behind a `deadline` reason (`deadline_fired`:
  `caller_deadline` or `source_deadline`); the core carries it into
  `coverage.partialSources[].deadlineFired`. A malformed one is
  `unavailable: transport`. The core's own per-source deadline still lands in
  `timedOut`.
- Selector amendment v1.3 (`docs/contracts/knowledge-v2/selector-amendment-v1.3.md`):
  two optional wire properties, the schema pin moves with it. A source that
  ignores them is unaffected. The source side ships as its own image;
  either side may release first.
- The default `timeoutMs` is now 8000, the maximum (it was 3000), for a
  `POST /knowledge-queries` that sends none, the MCP tool
  `relayhall_knowledge_source_search` included; the dashboard's Knowledge page
  and `relayhall knowledge search` send 8000. With 3000 a first search against
  a store that needs about 6 s still answered `partial` (`caller_deadline`)
  with no rows. The allowed range stays 500..8000.
- No migration, no new route or MCP tool, no Governor write path change.

### A Verifier verdict that overlaps another on a shared target retries instead of answering 409

- Two Tasks whose assignments share one access target (the same assignee's
  grant) verified at the same moment could refuse the second verdict
  `ASSIGNMENT_REFERENCE_BUSY` (409, "roll back and retry"), because the vehicle
  takes its reference locks without waiting. `POST /tasks/reviewer/{id}/run`
  (and `relayhall_review_run`, the CLI `review` command and the Verifier
  heartbeat) now roll the refused verdict back and re-run it whole, at most
  three more times with a small jittered pause, only on that code; both Tasks
  complete and the shared target is reaped exactly once. Sustained contention
  still answers the typed 409 and consumes no retry budget.
- A caller that supplies its own transaction (the native verdict) keeps owning
  the rollback and retry; the vehicle service still never retries.
- `taskReportAcceptanceLive` gains a deterministic case (a second connection
  holds the shared target's reference key; red on the base with the 409) and
  the grant-request mutation drill gains the matching control.
- No migration and no API shape change.

### A Warrant's linkage conceals a Project its viewer cannot read

- `GET /warrants/{id}/linkage` rendered the name and status of a Project anchor
  to a viewer who may read the Warrant but not that Project. A Project anchor
  now asks the Project read decision the Project lists ask: type and id stay,
  name and status are concealed, as they already were for Task and Phase anchors.
- The Map graph's Phase identities go through the same Phase read decision
  helper the Phase lists use (no behaviour change).
- `docs/authorization.md` states which Phase surfaces `listPointParity`
  measures and names the two that still return a Phase name without the Phase
  read decision: the Task-altitude Brief (still to be decided) and the raw
  `GET /approvals` list's `relatedPhaseName`.
- `listPointParity` gains the Project-anchor case (red on the base) and positive
  cases for an exact Phase grantee and a Project owner on
  `GET /projects/{id}/phases`; the inheritance drill gains the matching control.
- No migration and no API shape change.

### A Project's Phase list honours restricted Phases

- `GET /projects/{id}/phases` (the dashboard's Phases page and Phase picker)
  listed every Phase of a readable Project, including one marked restricted,
  so a Project reader saw the name, goal and description of a Phase that
  `GET /phases/{id}` concealed from them. The list now passes each row through
  the same Phase read decision `GET /phases` uses, after the Project's own
  concealment; a restricted Phase appears only to the callers that may read it.
- `GET /warrants/{id}/linkage` conceals the name and status of a Phase anchor
  the viewer may not read, as it already did for Task anchors.
- No migration and no API shape change. A credential with `projects:read` and
  no `phases:read` still lists the Project's unrestricted Phases.

### Default Verifier: the Phase route refuses a reader by name

- `PUT /phases/{id}/default-verifier` now answers a caller who can read the
  Phase but is not root, an administrator or the person owner of its Project
  with `403 DEFAULT_VERIFIER_REQUIRES_OWNER`, audited `denied`, the same answer
  the Project route gives. Reading the Phase means read on
  it, or read on its Project unless the Phase is restricted. Before, a Project
  grantee got a concealed `404` and a Phase reader a generic `403 FORBIDDEN`.
- A caller who cannot read the Phase still gets the concealed
  `404 RESOURCE_NOT_FOUND`, with no audit row. Nobody can set a default they
  could not set before.

### Shared-area writer list

- A knowledge source's organisation-wide shared area is readable by everyone
  the source admits and writable only by the Accounts on its writer list. The
  list now lives in RelayHall (migration 157, `knowledge_shared_writers`)
  instead of the source's deployment configuration, and reaches the source in
  the signed lifecycle snapshot as `shared_writers` (still schema version 1).
- Root and administrators (`admin`, `operator`, `orchestrator`) change it in a
  login session, with a reason and a step-up every time: the Access manager's
  new **Shared-area writers** panel, `relayhall shared-writers add|remove`, or
  `POST /knowledge-shared-writers[/remove]`. Bearer credentials and API keys are
  refused `SHARED_WRITER_REQUIRES_SESSION`; only people's Accounts can be
  listed. Every change is audited with the list before and after and noticed to
  the enabled notification endpoints; no Access profile reaches it.
- Anyone with `services:read` reads the list (`GET /knowledge-shared-writers`,
  `relayhall shared-writers list`, and the new MCP read tool
  `relayhall_knowledge_shared_writers_list`), including whether their own
  Account may write. There is no MCP write path.
- A row added with an expiry is dropped from the list and the snapshot when it
  passes, and the 60-second sweep removes it, audited as actor `system`.
- The snapshot names only listed Accounts it also exports as active people, so
  a listed Account outside the export selection never invalidates it. Changes
  reach the source in about 20 seconds.
- The audit page accepts its text filters from a link
  (`/audit?actionPrefix=knowledge.shared_writer`), which the panel uses.

### Group ownership transfer

- A Project's owner or a Task's account owner can now be moved **into, out of
  or between Groups** by root or an administrator (an `operator` session) on a
  signed-in session, with a step-up confirmation bound to the object. Bearer
  credentials, an appointed Main connector and MCP are refused
  `GROUP_OWNER_SESSION_ONLY`; other sessions `GROUP_OWNER_REQUIRES_ADMINISTRATOR`;
  a missing or foreign step-up `STEP_UP_REQUIRED`. Refusals never spend the
  token and are audited even though the transfer rolls back.
- `PUT /projects/{id}/owner` and `PUT /tasks/{id}/account-owner` accept
  `stepUpToken`. The audit row records the owner kinds, the Group's member
  count, the step-up token and whether root or an administrator decided.
- An administrator can undo their own move; a Task returned from a Group keeps
  the person as its explicit account owner. A disabled Group cannot receive
  ownership. Grants are untouched.
- The Project **Access** tab's owner selector and the **create form** offer
  enabled Groups (featured first) to root and administrator sessions, and ask
  for the step-up first. `owner-candidates` gains `groups[]`; creating with a
  Group owner is one transaction.
- A create with a Group owner sent with `Idempotency-Key` is retried under its
  own operation, `project.groupowned.create`, scoped to the credential (or
  login) that sent it: a second credential of the same principal repeating the
  key is decided afresh, never handed the stored Project. The plain create keeps
  `project.create`, scoped to the principal. Migration 156 adds the operation
  to the retry table's closed set.
- Transfers between persons are unchanged.

### Metrics scrape no longer JIT-compiles

- `GET /metrics` for a collector narrowed to explicit objects could answer
  `503 METRICS_UNAVAILABLE` once a board held enough Tasks: PostgreSQL JIT
  spent seconds compiling the scrape's authorization predicate, which overran
  the scrape's 5 s statement budget. The scrape now turns JIT off for its own
  read-only transaction, as the authority preview already does. The budget,
  the numbers and who may read them are unchanged.

### Default Verifier per Project and Phase

- A Project, and each of its Phases, can name a **default Verifier**. New
  tasks inherit it: a Verifier named at creation, else the default of the
  Phase the task lands in, else the Project's. Each task records where its
  Verifier came from (`verifierSource`). Changing or disabling a default never
  changes an existing task, and nothing is backfilled. Migration 155.
- The default is set on the owner plane only: `PUT /projects/{id}/default-verifier`
  and `PUT /phases/{id}/default-verifier`, from a login session of root, an
  administrator or the person who owns the Project (only root or an
  administrator on a Group-owned Project). Groups and Agents are refused.
  Dashboard: a picker on the Project overview and in the Phase form. CLI:
  `relayhall project set-default-verifier` and `relayhall phase set-default-verifier`.
- One usable-Verifier check (active, live chain, `tasks:write`, not the
  Assignee) drives a new **warning** when a task reaches Review without a
  usable Verifier: the move, `finish` and the MCP tools say why and are never
  refused. The dashboard shows a banner on such a Review card.
- **Census.** `verifierUnusable=true` on the task reads, "Without a usable
  Verifier" on the board filter, `relayhall tasks --without-usable-verifier`,
  and `verifierUnusable` on `relayhall_task_list` and `relayhall_task_graph`.
- `relayhall_task_create` and `POST /tasks` accept `verifierPrincipalId` only
  when it equals a Project or Phase default (`VERIFIER_NOT_ALLOWED`
  otherwise). Role writes on existing tasks stay off MCP.

### Full-tier PostgreSQL services start on a busy disk

- CI only: the full tier's `relayhall_ci` PostgreSQL services set
  `PGCTLTIMEOUT: '300'` and `POSTGRES_INITDB_ARGS: --no-sync`, so a slow
  runner disk no longer makes the service exit during its own initialisation.

### Authority-edit approvals: the chosen lifetime is recorded and enforced

- The Approvals hub now offers every authority-edit request both lifetimes:
  **Until a date** (or **Until this task ends, or a
  date**, when the request names a related task) with a UTC revert date, and
  **Keep (until narrowed)**. Before, a request with no related task offered
  only "Keep", so the shortest lifetime on offer stored no revert at all.
- The approval records the chosen lifetime and its revert date, and the
  decided item shows them. At that time (within a minute) the board's sweep
  removes exactly the scopes the approval added, audited, once; the
  credential's own expiry does not change. Keep stands until someone narrows
  it.

### Group ownership by tier

- A Project, Task or Report owned by a **Group** now gives its members access by
  tier: every active member reads and uses it; a member holding a live
  **owner** or **manager** role also writes, claims, finishes and releases it.
  No tier gives `admin`, Shepherd or Verifier authority, and the role ceiling
  still decides first (a viewer only reads).
- A Group-owned Project reaches its Phases and Tasks: Tasks with no explicit
  account owner follow the Project, and Tasks someone else owns are still read
  by members and get the ordinary Task write subset from owners and managers,
  while the Project is active. A restricted Phase or Task is hidden from plain
  members and stays editable by owners and managers.
- Disabling a Group principal, a member leaving or being disabled, and an
  inert role row each take effect on the next request. Connectors and Agents
  reach Group-owned objects only through their Account, inside their own()
  limits, and the Agent-mint ceiling follows the same rule.
- Charter approval of a Group-owned Project stays with administrators in this
  release (the owner-role gate arrives later; see "Group owners' acts and the
  manager lens" above).
- No migration. One shared SQL fragment serves point checks, lists, the
  authority preview and the mint ceiling.

### Step-up riders

- A step-up refusal whose audit row cannot be written now fails the callback
  (`500 SSO_STEP_UP_FAILED`, or the refused landing with that code) instead of
  answering the named refusal; the request still stays refused and
  uncollectable.
- `403 STEP_UP_REQUIRED` carries the `stepUp` challenge on every path: a
  credential reveal sent with no token, the Group ownership-status act and an
  owner removing a Group manager no longer drop it.
- The challenge gains `methods`: the proofs the caller's own Account can give,
  the same set `GET /auth/step-up/methods` answers.
- The Access manager's warrant create and edit, the Grants page edit, the
  connection permissions editor and workflow setup with a new Warrant now ask
  for one more confirmation when the board answers the challenge, and send the
  same request once more.

### Grant request review narrowing

- Access manager and the Approvals hub now let a human decider remove requested
  grant rows or verbs, keep fewer exact objects, replace all-of-type with exact
  IDs, and shorten the expiry before step-up. Invalid or empty edits cannot be
  approved; approving as requested and denying still work.

### Group roles: owners and managers

- A Group can now record its **owners** and **managers**. A root login session
  appoints and removes them (`POST` and `DELETE /groups/{id}/stewards`), and
  `GET /groups/{id}/stewards` lists them, owners first, each flagged **live**
  or **inert** with the reason (`principal_inactive`, `elevated_role`,
  `not_a_member`). Only parentless human or service Accounts without an
  elevated role can hold a role; rows are never edited.
- A Group owner can remove a **manager** in their own Group with a step-up
  (`DELETE /groups/{id}/managers/{principalId}`). Owner rows are removed by root
  only, and no route lets an owner appoint anybody yet.
- A live owner or manager sees the directory group catalog's **steward rows**
  (counts over their Groups' members, never identities) and their Group's grants
  without the grantor (`GET /groups/{id}/grants`).
- Deleting a Group with role rows is refused `GROUP_HAS_STEWARDS` (a count).
  Terminating an Account leaves its role rows in place, inert.
- Roles granted no edit right in that release; the "Group ownership by tier"
  entry (above) gives live owners and managers the edit tier. No MCP tool reads
  or changes a Group role. Migration 152 creates the relation.
- `relayhall group steward list|add|remove` lists, appoints and removes Group
  roles from the CLI (root login session; exact UUIDs; no step-up).
- The Access manager has a **Group roles** panel: pick a Group to see its
  owners and managers, live or inert with the reason. A root session can
  appoint and remove there.

### Step-up re-authentication that names its cause

- An Identity provider can carry a root-only `stepUpPolicy` (migration 153)
  choosing which standard question a step-up asks it: `prompt_login`
  (default true), `max_age` (default 0; `null`, 0 or 10-300 seconds) and
  `sso_step_up` (`enabled`/`disabled`). No policy is the previous request
  byte for byte, and a step-up never inherits a `prompt` or `max_age` from
  `extraAuthorizeParams`. The acceptance is unchanged: `auth_time` must be no
  earlier than the request, with no skew, under every policy. A provider that
  ignores `max_age=0` but honours a positive `max_age` stops needing a
  sign-out and a double sign-in once root sets
  `{"prompt_login": false, "max_age": 30}` for it, in the Access manager's
  Identity provider panel or with `PATCH /identity-providers/:id`.
- The step-up callback names its causes: `SSO_STEP_UP_NOT_FRESH` (the
  provider reused an earlier sign-in) and `SSO_STEP_UP_PROVIDER_DECLINED`;
  the login callback keeps `SSO_ID_TOKEN_REFUSED`. Every refused step-up now
  writes `auth.step_up.refused` with its reason (a stale `auth_time` used to
  leave no audit row), and both it and `auth.step_up.reauthenticated` record
  how far `auth_time` was from the request and what the provider was asked.
- `403 STEP_UP_REQUIRED` carries `stepUp: { error:
  "insufficient_user_authentication", action, targetId, max_age: 0 }`; an
  approval decision that meets it reopens the confirmation once.
- The step-up dialog says why a confirmation did not count, offers one
  "Try again" (always a new request), stops offering it after a second
  reused sign-in, and never suggests signing out.

### Knowledge write door — shared compartment answers

- A source may answer a note proposal with a `base` target compartment (its
  shared area) beside `personal` and `project`; the core relays, previews and
  commits it unchanged. The source still decides writability; no tool, scope
  or authorization changes. Any other compartment kind remains
  `source_protocol_error`.
- A source refusal `reserved_name` (403: the rendered note name is reserved
  for curator files; choose another title) now passes through the write door
  unchanged with `refusedBy: source`, like the other source refusals, instead
  of becoming `source_protocol_error`.

### Retire writer-less Task runtime fields

- Retired `completed_by`, `active_agent`, `acp_session_key`, `session_refs`,
  `last_checked` and `auto_created` in one migration. Task contracts and UI no
  longer expose these fields. Verifier evidence now comes from canonical
  implementation-session records and Task links; historical receipts stay
  immutable. Session existence or Task status alone never proves live work.
- A `POST /tasks` or `PATCH /tasks/{id}` that still sends one of the six
  retired keys has it silently dropped; this release adds no `FIELD_RETIRED`
  refusal for them. Migration 151 destroys the six columns' values (no copy);
  the release backup is the only preservation. It does not touch the metrics
  tables. Reserved migration 150 (metrics events) lands in a later release.

### My connections credential selection

- Setup and Advanced now let an owner choose the exact credential on a
  connection that has several. The permissions editor, step-up and credential
  details follow the chosen ID, so an API credential cannot be mistaken for the
  MCP credential in use. Switching discards unsaved edits; a missing credential
  after refresh requires a new explicit choice.

### MCP free-text trust boundary

- All MCP tool responses now mark every JSON string leaf as untrusted data or
  fence the complete plain-text, scalar, array or error body. The shared HTTP
  and stdio result path preserves existing JSON fields and refuses a root
  marker collision, covering new tools and fields alongside the existing ones.

### Current authority visibility

- Self REST/MCP/CLI and owner what-if previews show bounded live object actions
  and evaluator sources for task roles, Agent context, assigned claim and chain
  authority. The Access manager selects a credential and pages object types.
- Current credential/chain/terminal/lease limits remain; previews grant nothing.
  Agent mint audit records transaction-time context coordinates and basis.

### Warrant-carried Task unassignment

- A plain Task writer can fully unassign a Warrant-carried Task with
  `PATCH /tasks/{id}` and `executionProfile: null`. The assignment and Warrant
  pointer clear together, and the Task's Warrant-derived access is revoked.

### MCP Task history readers

- Added read-only Task stream and merged timeline tools over the existing
  guarded REST routes. Stream pages and timeline cursors expose only history
  visible to the caller; redacted content stays suppressed. Both formats mark
  board text untrusted and provide bounded continuation for long pages.

### Stored Task role grants

- Execution, Verifier, Shepherd and bound Agent roles now carry bounded Task
  and context grants on their own principals. The role and Agent bound-task
  role are stored, with a backfill for live assignments. Verifier and Shepherd
  access is read-only except for the Verifier's own verdict act; an implementer
  may write its Task. Role grants are reaped on terminal state, role departure,
  disable and credential revoke, and Agent link dates follow lease renewal.
- Agent mint session, approval and warrant paths now preserve the requested
  role. A warrant must cover the role's derived grant set as well as requested
  authority. Phase descriptions are available over REST, MCP and Brief.
- An Account-landed assignment link from before this release that the upgrade
  could not replace (an administrator holder, or an assigner it could not
  attribute) still loses a reference the Task stops making: the row is revoked
  under the usual shared-row rules. Nothing new is ever added to such a link.
- A Verifier or Shepherd change on a completed or archived Task is recorded
  without creating role rows; rows are materialized for live Tasks only.
- An Agent's role rows follow its live credentials: an undated live credential
  leaves them undated, and only an Agent with no live credential is refused.

### Task archive MCP parity

- Dedicated single-Task and completed-only bulk archive tools now use the
  existing REST authority and return its archive warnings and per-Task results.
  An appointed Main connector can restore through the existing MCP tool;
  `task_move` continues to accept archived status. Archive retry behavior is
  documented explicitly.
- The MCP/REST archive parity drill (`npm run test:archive-mcp-live`) runs on
  every full-tier CI run as the last step of `assignment_coupling_controls`,
  after its own compiled build.

### Account-bound metrics — first core step

- A dedicated `metrics:read` collector can scrape current readable project
  and task gauges with bounded, opaque labels. Unimplemented source families
  are marked unavailable. This first step leaves the remaining metrics,
  plugin and Governor deliverables open; deployment setup and authorization
  rehearsal retain their normal gates.
- Tests: the live metrics suite asserts totals as deltas over a baseline scrape, so it holds on a shared database.

### Account-bound metrics — completion events

- Task completions are recorded once per Task in Account-bound events with
  an opaque lifetime dedupe key, so reopening and completing again does not
  count twice and pruning detail rows never resets cumulative totals. The
  collector exposes completion totals, a UTC-day count and a rolling 24-hour
  count; Account deletion removes readable data and keeps only the opaque key.
- Upgrade order: a database that already applied migration 151 applies 150
  alone afterwards (pending migrations run in filename order). Migration 150
  creates only metrics tables and functions plus two AFTER triggers on Tasks
  that read the status, completion time and Account owner; it reads none of
  the columns 151 retired.

### Built-in workflow guidance

- Task and Phase Briefs and individual MCP Task/Phase reads now include the
  existing built-in guidance even without project customizations. Detailed MCP
  reads keep parseable entity JSON with a top-level `workflowGuidance` string;
  REST entity responses stay unchanged. The Task Brief distinguishes native
  finish from external worker tracking and Shepherd handover.
- MCP initialization and the session Brief now include the same product-owned
  guidance for worker Task and Report tracking, independent verification,
  bounded orchestrator discovery and narrow escalation at a real blocker. It
  distinguishes native claim/lease work from external work already assigned to
  a Task, and keeps board free text untrusted. No new endpoint or authority is
  granted by the guidance.

### Verifier-owned task success criteria

- Normal task create/update refuses `successCriteria` and `success_criteria`
  with `400 SERVER_WRITTEN_FIELD`. Blueprint instantiation preserves its
  server-side criteria seed. The assigned Verifier or account owner or appointed
  Main connector writes through one audited route, also available as
  `relayhall_task_success_criteria_set`. Task pages display criteria read-only
  to implementers and offer lawful Verifier edits.
- The schema-wide live contract now covers criteria refusal, authority,
  audit rollback and MCP parity; a persisted-column mutation control reproduces
  the implementer rewrite on the former ordinary PATCH path.
### Charter approval audit

- The existing human Project Charter approval now records one metadata-only
  `charter.approve` event in the approval transaction, including unchanged
  content. Authenticated refusals record a denied receipt. Audit or commit
  failure rolls approved Charter changes back; no pending Approval state or
  authority change is introduced.
- The audit pin, disposable-router gate and four mutation controls cover
  successful and refused receipts, transaction coupling and metadata privacy.
### Grant creation identity labels

- Creating an access grant now returns its resolved identity summaries, so
  the appended row names its holder immediately without a page refresh.
### Task guidance editing

- Removed the unsupported Agent instructions editor, which could appear to
  save edits without storing them. Task details now direct operational
  guidance to Notes and hard limits to Constraints, preserving both existing
  fields and their save behavior.
### MCP Task creation input contract

- Task creation now refuses undeclared MCP arguments by name before any REST
  operation. Its advertised schema also forbids additional properties;
  supported fields and retry headers keep their existing behavior.
### Blueprint retry bounds

- Blueprint Task retry defaults and retry placeholder bounds now accept only
  integers from 1 through 10, matching Task storage. Validation and fresh
  instantiation refuse invalid documents by name before creating workflow
  records; committed retries retain their original receipt.
### Knowledge write door — governor ceilings

- Record the knowledge source's v0 write-door defaults for open proposals per
  Account, daily commits per Account and open proposals globally, including
  their refusal statuses and `open_ceiling` reason. These are adjustable
  governor settings; changing them requires preflight and a quiet-window source
  recreation, not a code release.

### Skill and Account management audit coverage

- Skill registry creation, versioning, review decisions, retirement, audience
  changes, deletion and Project pins now commit one safe audit row with each
  write. Actor-aware refusals are audited separately without Skill prose.
- Account creation and field/status edits now commit their audit rows with
  the Account change. Audit-write failure rolls back the change and preserves
  read caches; free-text display names and purposes are omitted.

### Edit forms and approvals for authority changes

- My connections now opens an in-place permissions editor from Setup. It shows
  delegable scopes, a widening lifetime and step-up, the live Agents under the
  connection, per-Agent Revoke and a narrow-all option. The warrant registry
  and grants page offer Edit beside their existing actions, with the applicable
  lifetime and dependent-task controls. The Approvals hub shows an edit's
  object kind, field changes and chosen lifetime, and asks for a lifetime when
  approving an agent-filed edit.
- A rejected approval decision that changes no state leaves its step-up token
  available for a corrected attempt. Direct one-act edits by a signed-in
  person do not count against agents' pending or daily request quotas.

RelayHall is a fresh product: it evolved out of an earlier internal dashboard,
but this repository's history begins with the RelayHall Phase 1 rebuild.
`v1.0.0-beta.1` is the first public release; the entries under it are the
private milestones that roll up into it.

## [v1.0.0-beta.1] — release candidate

The first public beta candidate. It includes clean first-run administrator
setup, local Account passwords with visible save outcomes, and guidance for
choosing Account roles. The features below are integrated. Known limitations
are listed at the end of this entry and in the README.

### Board and projects

- **Tasks** — Subtasks with verifier-owned completion, dependencies,
  priorities, Assignees, typed References, an ordered activity stream, and an
  explicit review/stuck lifecycle.
- **Projects** — a Charter as the project's authority index, Phases grouping
  Tasks under one outcome, and typed Resources (repository, environment,
  workspace, reference) with atomic replacement, revision and If-Match
  concurrency.
- **Reports** — durable handovers and evidence, with archive semantics and an
  optional structured handover object.
- **Visibility** — a Task inherits its Project's visibility, anchored so the
  inheritance follows a live Project rather than a stale reference.
- **Inbox phase** — a Project can name one inbox phase; a Task created without
  an explicit phase on any surface (dashboard, REST, MCP, CLI) lands there
  with status Ideas, an explicit phase or status still wins, and the default
  is suspended while that Phase is archived or restricted (card b13e5ac9,
  migration 141; no Project is seeded).

### Identity, authority and governance

- **First run** — while a deployment has no administrator, the sign-in screen
  offers to create the first administrator Account; the act is audited and the
  step disappears once an administrator exists. The dashboard password set at
  install remains as audited break-glass.
- **Accounts and credentials** — Accounts are **keyless**: a person acts
  through a login session and a service Account through its Connectors, and the
  scoped, revocable `rh_` credentials belong to the Connector and Agent layers,
  listed, issued, rotated and revoked on the owner plane.
- **Scopes** — `<objects>:<verb>` with `read / write / use / invoke / admin`
  verbs, the `root` sentinel, fail-closed mapping for unmapped routes, and
  management gates on every registry mutation.
- **Object-level grants and Access profiles** — `(grantee, resource, verb)`
  authority evaluated by one shared predicate, administered on the owner plane.
- **Grant requests** — an Agent or Connector that lacks authority asks for it
  with `relayhall_access_request` or `POST /delegation/access-requests`, naming
  the objects, the verbs, a reason, an expiry of at most 90 days and the task
  or phase it is for. Filing changes nothing until root or an administrator
  approves it on the board after step-up; approval writes expiring grant rows
  on the requester's Account, revoked when the related task (or, for a
  phase-only request, the phase) is completed or archived. The approvals queue
  shows the request's kind, rows, reason and links, and a requester's own view
  says what became of each row. Amendment AZ-A9, ratified 2026-10-10 (E43);
  administrators now decide agent-mint requests too, beside the owning
  Account and root. (`785e1eed`)
- **Credential requests** — a Connector that lacks a scope asks for ONE new
  credential on itself carrying it, with `relayhall_access_request` (kind
  `credential`) or the same REST route: the scopes (never root or `*:admin`),
  an optional transport pin and label, a reason, an expiry of at most 90 days
  and the task or phase it is for. Scopes its live credentials already carry
  are refused by name. Root or an administrator decides it on the board after
  step-up, seeing the credentials the Connector holds and which scopes are
  new, and may untick scopes, shorten the expiry or narrow the pin. The same
  credential that asked then collects the new one within 24 hours and
  receives its key once; the board stores the key nowhere, and the
  Connector's current credential stays live. The credential is issued
  through the board's one issuance core, capped by the decider's authority,
  and revoked when the related task or phase is completed or archived.
  Migration 145. (`785e1eed`)
- **Edit in place** — a Connector credential's scopes and transport pin, a
  warrant's ceiling, scope ceiling, caps, expiry and pin, and a grant's verb,
  expiry and object are now changed on the existing object, which keeps its id
  (and a credential its key and secret), instead of being re-created:
  `PATCH /credentials/{id}`, `PATCH /warrants/{id}` and `PATCH /grants/{id}`,
  from a signed-in session only. The server decides whether an edit narrows or
  widens. Narrowing saves at once, for root, an administrator or the owning
  Account, and can narrow every live Agent under the connection or warrant to
  the new scopes in the same act. Widening is one approved act with a step-up,
  recorded as an Approval of the new kind `authority-edit`, and its decider
  chooses whether it stays or ends with a task (reverted automatically,
  field by field, removing only what it added; an edit no revert could undo
  by narrowing cannot end with a task, and a revert that cannot remove
  everything the widening added stays due for a person instead of being
  closed); an owning Account that is not an
  administrator widens only within the access it holds itself. An agent that
  lacks scopes on its own credential asks with `relayhall_access_request` kind
  `authority-edit`, and a person approves it on the board; the scopes are
  added to the credential it already holds. Every edit is audited with the
  value before and after, and every refused edit, a concealed one included,
  with the refusal. Credential issuance and editing now share one
  policy check (`assertCredentialPolicy`). AUTHZ amendment AZ-A13, ratified
  2026-10-11 (E95). Migration 148; the dashboard forms follow separately.
  (`1a38270d`)
- **Edit in place: the residual a revert keeps is named** (owner ruling E148,
  card `1a38270d`) — when a widening approved "until this task ends" was
  narrowed by a later edit to a value that still exceeds the one before it (a
  credential transport `mcp` → `any` tightened to `api` by its owning Account,
  a warrant pin likewise, a grant selector moved from every object to another
  object), the revert keeps that residual, as it always did, and now names it:
  the closing `approval.revoked` record carries `residual: [{field, before,
  approved, now}]` and a reason naming each field instead of "nothing the
  widening added is still present", and a revert that also took something
  back names it in its own audit row. The naming covers every edited field,
  so the closing reason is always true. No change to what a revert writes.
- **Edit in place: E2 binds edits too** (owner ruling E149, card
  `1a38270d`) — `knowledge-contents:write` reaches an Agent credential only
  through a mint that requests it explicitly; adding it to an Agent
  credential by edit is refused `422 AGENT_SCOPE_MINT_ONLY` (ahead of
  `AGENT_CREDENTIAL_NOT_EDITABLE`), root included, on `PATCH
  /credentials/{id}`, the decide on `/approvals` and the agent's door (`POST
  /delegation/access-requests`, `relayhall_access_request`), each with a
  durable denied audit row. Connector credentials are unaffected.
- **Assignment grant expiry** — the read grants an execution assignment writes
  on the assignee's Account now expire three months after the assignment by
  default. The assigning act may set `roleGrantExpiresAt` on `POST /tasks`,
  `PATCH /tasks/{id}`, `POST /tasks/{id}/recover` and the matching MCP tools:
  any earlier or later future date, set by whoever makes the assignment, or
  `'unlimited'`; a past date is refused `INVALID_EXPIRY`. No other request
  field dates the rows. A row several Tasks share is dated at the latest of
  their dates, an owner-made row is never re-dated, every date change is
  audited as `grant.expiry_change` with the date before and after, and the
  Task's Assignment access panel shows when each row ends. Existing
  assignments keep their rows until the Task ends.
  Built from ratified amendment AZ-A10 clause 6 (E43, E62); the AZ-A10 role
  rows are not built yet. Migration 143. (`785e1eed`)
- **Warrant ceiling rules on the form** — the Access manager's New warrant
  form takes a warrant's ceiling as rules as well as an existing published
  Access profile: one row per resource type with its selector form, ids and
  verbs, or a JSON array of rules pasted in and checked before any row is
  filled. The form refuses what the server would refuse before step-up is
  asked for, the profile selector and the rules exclude each other, and the
  server publishes the rules as the warrant's own Access profile in the same
  act and pins that version. A refusal is shown inside the form as the server
  sent it, and a warrant's details list the rules its pinned version carries.
  Dashboard only: the route, the API and the database are unchanged.
  (`785e1eed`)
- **Skill publication audit** — publishing a Skill Version, from the Skills
  page, the approvals queue's skill-publish item, the CLI or REST, writes one
  `skill.publish` row to the audit log against the Skill: who published and
  how they signed in, the Version and its number, the status it left, the
  Version it replaced and its content digest. The publish note is never
  recorded. The row is written in the publication's own transaction, so a
  refused or failed publication leaves none. Code only, no migration.
  (`eb7c0271`)
- **A Group is also a principal** (AZ-A12 build 1) — every Group now has a
  principal of kind `group` with the same id and the handle `group:<id>`,
  created with the Group and renamed with it; migration 146 gives existing
  Groups theirs and infers no ownership. A Group principal never acts: it has
  no credential, login session, Identity link or home group, is never a Group
  member, a parent, a Task role holder, a Report author or a principal grantee,
  and a token naming one is `401`; each is refused by name where a route
  reaches it and by a database backstop everywhere else. Every
  `/principals/{id}` change refuses it (`GROUP_PRINCIPAL_MANAGED_BY_GROUPS`,
  audited) and `GET /principals` leaves it out unless asked for `kind=group`.
  New: `PUT /groups/{id}/ownership-status`, a root login-session act with
  step-up, audited; Group delete refuses `GROUP_OWNS_OBJECTS` (counts only)
  and terminates the Group principal. Plumbing for Group ownership: nothing
  reads Group ownership yet and nothing is visible in the dashboard
  (card 20f40e40).
- **Settings governance** — deployment settings carry their own authority and
  audit trail rather than being edited as free configuration.
- **Single sign-on** — OpenID Connect login and SCIM provisioning against an
  external identity provider, both optional.

### Surfaces

- Dashboard GUI, the bundled `relayhall` CLI, REST with OpenAPI, an
  authenticated WebSocket feed, a cursor event feed and signed webhook
  delivery.
- An authenticated MCP server served in-process, over Streamable HTTP at `/mcp`
  and over stdio, both generated from a single registry of MCP Tools so the two
  transports cannot drift.
- **Idempotency for mutating MCP Tools** — once a call is recorded, an exact
  retry under the same key returns the original result; the same key with a
  different request is always refused; and Agent minting refuses a repeated key
  rather than replaying, because the one-time pack is never stored. Each
  record's scope — credential or principal — is declared per operation and
  enforced at the write. When the record cannot be written the call fails closed
  and names that: the act may have landed while the token did not, so the caller
  is told to re-read and retry with a new token.
- **Decisions and notifications reach the person** — the dashboard says
  "N decisions need you" from the self-scoped pending approval queue, and a
  count it cannot read is an error with Retry, never zero; a bell in the sidebar
  account row (and in the closed mobile bar) counts
  unread notifications plus pending decisions and opens a panel of the newest,
  with mark read; `/dashboard/approvals` lists every approval through the same
  queue the Access manager mounts and shows each item's own ledger in a drawer
  (`?approval=<id>`); `/dashboard/notifications` lists notification history
  with type and unread filters, and its Timeline tab says what the timeline
  will show. Both pages are reached by link only: no menu entry was added, and
  nothing changed on the server (card b1e3b16d, lane L1).
- **Approvals are a tab of the notification centre** —
  `/dashboard/notifications` has three tabs, Notifications, Timeline and
  Approvals, addressed by `?tab=` and switched with the keyboard (Left and
  Right arrows, Home, End); the browser tab's title names the open one. The
  Approvals tab is the approvals hub itself: the same grouped list, drawers,
  step-up and filters as `/dashboard/approvals`, rendered by one component,
  and `?tab=approvals&approval=<id>` opens that item's drawer. The bell's
  "Needs your decision" row, its approval rows (and the approval rows of the
  notification history and the dashboard's notifications card) and the
  dashboard's "Review decisions" link now open the tab, and the bell's panel
  links it beside See all and Timeline. `/dashboard/approvals`, its
  `?approval=<id>` link and the Access manager's "Open in approvals hub" link
  are unchanged. Frontend only (card e2dd52b8 Part A, owner E84).
- **The Tasks board Phase filter follows the Project filter** — with Projects
  selected, the Phase dropdown lists only their Phases; with none selected it
  lists every Phase grouped under its Project's name. A selected Phase outside
  the chosen Projects is cleared, both when the Project selection changes and
  when a link or stored filter state arrives with one, and the filter bar says
  which Phase it cleared, so a Phase of another Project can no longer narrow
  the board to nothing. The dropdown gains a "Search phases" box matching a
  Phase's name or number (`10` or `#10`), with the Project search's keyboard
  behaviour and an explicit accessible name. Frontend only: the board reads the
  existing `GET /phases` and `GET /projects` lists (card 096fda30, owner E67).
- **Notification history with read state per Account, and one review page
  for every pending decision** (MIGRATION release: 144 adds the read state) —
  the bell and `/dashboard/notifications` now read the full history the board
  already keeps: status moves, stuck notices, verification requests, approval
  decisions and skill version decisions. The history filters by type, "My
  work" (the default) or everything you can see, and unread, and pages with
  Load more. Marking a row read marks it read for you only, "Mark all read"
  reaches only the rows under your filters, and the first deploy marks old
  history read. The stuck notice still reaches only the task's shepherd (else
  creator, else owner). `/dashboard/approvals` groups every pending request,
  including skill versions waiting for review that you may publish, into
  sections: one per Group, then Shared, Private, and Board-level. Each request
  says who asked, what exactly, when, and who decides it, and requests are
  decided through the existing flows only. Native verification requests still
  waiting on a task's verifier are listed there too, read-only, on tasks you
  can read: who asked, which task, when, and the verifier. Nothing decides them
  on the page, and they are counted as "waiting on a verifier", never as a
  decision. The dashboard notice, the bell and the hub count only the
  decisions you may make. Approval drawer and request
  links use the dashboard link ink with hover and focus states, the drawer's
  history names every ledger action including revoked, and each sidebar
  widget's frame is named by its visible label ("Activity Status", not the
  plugin id). Routes: `GET /tasks/notifications` gains `who`, `type`, `before`
  and `limit`, its two POST routes act on the caller's own state, and
  `GET /approvals` gains an opt-in `?view=hub` (kinds `agent-mint`, `grant`,
  `credential`, `skill-publish` and `native-review`). No decision route was
  added (card b1e3b16d, the L2 and review-page lanes; cards 6dc53ea0 and E64).
- **The Access grants form keeps what you entered** — after a grant is
  created, the form keeps the identity, resource type, permission, specific
  resource ID and expiry, so the next grant differs only in what you change.
  Before, a successful create put Resource type back to `project` and
  Permission back to `read` and cleared the resource ID and the expiry, so a
  second grant in a row could land as `project` on every resource with no
  expiry. The status line now names the grant it created (permission,
  resource type, the resource or every resource of the type, expiry and
  identity) and says the form kept those values, and a grant with a blank
  resource ID, which covers every resource of its type, asks for confirmation
  first. Frontend only; the grants API is unchanged (card 21787b03).
- **Agent sessions hides short sessions, and gains a reporter filter and paging**
  — the Sessions list no longer fills with empty sessions: a session with at
  most 3 events, lasting under 2 minutes, and with no model and no tokens is
  hidden by default, on the server before the 50-row limit, and counted. "Show
  N short sessions" lists them, and the page says what "short" means. Reporter
  and Product selects narrow the list on the server, "Load more" pages through
  it, and the 20-second poll refreshes every loaded page without resetting the
  filter, the toggle or an open timeline. A short session's deep link still
  opens it, and the plugin bridge still receives every session. Stats keep
  counting every session and event and now say how many are short under the
  Sessions and Events figures. `GET /telemetry/sessions` gains `includeShort`,
  `connectorId`, `sourceProduct` and `offset`, answers with `hiddenCount`,
  `shortCount`, `total` and `nextOffset`, and refuses a malformed filter with
  `INVALID_SESSION_FILTER`; `GET /telemetry/stats` gains
  `totals.shortSessions` and `totals.shortSessionEvents`. Retention is
  unchanged. Code only, no migration (card 0ac41d40, owner E89 (b)).

### Registries

- **A Skill name in the path is refused, not a server error** — every
  `/skills/{id}` route answered `500 INTERNAL_ERROR` when the path carried a
  Skill's name in place of its id, such as
  `GET /skills/relayhall-release-review`: authorization resolves a Skill by
  name, so the name reached the handler, which passed it to a uuid-typed
  read. Once authorization admits the request, each route now refuses an id
  that is not a full UUID with `400 INVALID_SKILL_ID` before it reads
  anything, and a Version reference that is neither a Version UUID nor a
  Version number from 0 to 2147483647 with `400 INVALID_SKILL_VERSION_ID`;
  `relayhall_skill_get` returns the same refusals. An unknown UUID still
  answers `404`. The same defect on `GET /principals/{id}/credentials` and
  `POST /principals/{id}/terminate` (any non-UUID id) now answers
  `400 INVALID_PRINCIPAL_ID` after the route's authority check. Code only,
  no migration (card 9cdc6b27).
- **A path id that is not a full UUID is refused on every family, not a
  server error** — the census of the same class, driven through every
  mounted route with a path parameter, found it on eleven more families, and
  each now refuses such an id by name with `400` before anything reads it.
  Projects (owner ruling E159, "refuse names"): a Project's name in the path
  passed authorization, which resolves names, and answered `500` on about
  twenty handlers and `503` on the owner paths; any `/projects/{id}` route now
  answers `400 INVALID_PROJECT_ID` for an id that is not a full UUID (a
  caller the route ceiling refuses keeps its `403`), and a malformed Resource
  or pinned Skill id `400 INVALID_RESOURCE_ID` / `400 INVALID_SKILL_ID`; no
  name is resolved to an id. Tasks: authorization resolves an 8-character Task
  id prefix, and about twenty handlers answered `500` or `503` for one (and
  `POST /tasks/{id}/brief` never answered at all); every Task route now
  answers `400 INVALID_TASK_ID`, and a malformed Lease id
  `400 INVALID_LEASE_ID`. `PATCH` and `DELETE /personalities/{id}` take the
  Personality id (`400 INVALID_PERSONALITY_ID` for every non-UUID name before
  lookup, after root authority; unknown UUIDs retain `404`; `GET` still reads
  by slug). Identity-provider routes answer `400 INVALID_IDENTITY_PROVIDER_ID`,
  `INVALID_IDENTITY_LINK_ID` or `INVALID_GROUP_ID`; credential reveal, revoke
  and rotate `400 INVALID_CREDENTIAL_ID` after their authority check;
  `DELETE /notification-endpoints/{id}` `400 INVALID_NOTIFICATION_ENDPOINT_ID`;
  `GET /appearance/asset-versions/{id}` `400 INVALID_APPEARANCE_ASSET_ID`;
  `DELETE /auth/sessions/{id}` `400 INVALID_SESSION_ID`; the OAuth consent
  read and decision `400 invalid_request` with code
  `INVALID_AUTHORIZATION_REQUEST_ID`. A Version number past 2147483647 (an
  integer column) answers `400 INVALID_QUERY_VALUE` on a Charter or
  descriptor Version and `400 INVALID_VERSION` on an Appearance revert. The
  account-owner arm of authorization no longer reads an identifier that is
  not a full UUID, so the admin-action Task, Phase and Report routes answer
  the caller's ordinary refusal instead of `503`. The MCP tools that compose
  these routes return the same refusals. A full UUID, in either case, answers
  exactly as before. Pre-read Version and Personality refusals match Express's
  case-insensitive fixed words and optional trailing slash while preserving
  identifier spelling.
  The pinned endpoint probe puts its tsx sockets in short per-run temporary
  directories, independent of clone path length. A mocked
  per-file route census complements the real-PostgreSQL census. Code only,
  no migration (card bc847bd0).
- **Sidebar account row** — the pinned row shows only a small avatar, the
  signed-in account name and the notification bell; the Settings link sits
  immediately above Logout, where the less frequent actions live; the identity
  widget's fold is labelled "Activity Status" instead of the legacy "NIM ORB".
  The left menu itself is unchanged.
- **Skills** — the instruction registry with curated starter seeds.
- **Personalities** — five built-in defaults plus board-managed rows;
  board-native, with external collections imported by review.
- **Services** — registered external systems, Connectors, and versioned
  capability descriptors.

### Telemetry and reporting

- A telemetry envelope with a Tier-0 policy engine, ingest derivation and
  descriptor governance, a deployment-wide rate gate, single- and batch-event
  ingest, a governed raw store written by the same statement as the event,
  quarantine with an owner and a quota, and declared retention.
- Sessions and Stats are always-on surfaces that render the presence
  projection built from ingested telemetry. No reporter ships in core and
  the board never reads harness state, so both pages render their
  documented empty state until a reporter feeds them.
- **MCP-derived sessions** — a Connector that declared a telemetry tier and
  works through the board's MCP server now appears on Agent sessions from its
  own tool calls, as an `mcp` source under its display name: a session row
  when its credential bootstraps, a heartbeat bounded to one a minute per
  session, `stale` after the shipped nine-minute window, `finished` when the
  credential bootstraps again or its bootstrap lapses, and a link on the
  Task's liveness chip while it holds that Task in progress — with several
  held, the one it last named in a `taskId` brief, a claim or a move, which
  the link keeps while that Task is held. The rows are the
  caller's own Tier-0 telemetry, written through the reporters' write paths
  under its own authenticated chain; nothing outside the telemetry tables
  changes, no argument can name another owner, and a Connector that declared
  no tier is never shown. The Sessions table gains a Reporter column, and
  Sessions and Stats name a reporter by its display name. No migration.
  (`35b73092`)

### Blueprints

- **Blueprints** — portable, versioned plans in a registry with a draft →
  review → published lifecycle, import and export, an instantiation contract
  with its own ledger, and a separate Warrant-bound setup step. Reachable from
  REST, the CLI and MCP.
- **Phase capture and one-form use** — save a Phase as a Blueprint, carry
  placeholder toggles into the task editor, browse a tile registry, use a
  Blueprint from a single form, follow portable references with access
  warnings, and set up a Blueprint's workflow immediately after creating it. An
  empty plan is refused rather than instantiated.
- **Personality versions** — Personalities carry immutable versions, so a
  Blueprint reference keeps meaning the same instructions it was written
  against.

### The living Map

- One continuous, size-truthful plane carrying Projects, Phases, tasks and
  their dependencies, with persistent Project and Phase backgrounds,
  directional dependency ports, transverse Report attachments, and connected
  Organic territories that keep exact Phase identity.
- Three organizations — Horizontal, Vertical and Organic — on the same plane,
  with a fit-all zoom floor and one level-of-detail model. The earlier Radial
  organization is retired, with a migration for saved state.

### Settings

- **One Settings destination.** Deployment administration and personal
  preferences live together, with concealment decided inside the route element
  by the same match the router uses, and the root check after the session
  check.

### Authorization defects found and closed

Each of these was a real defect in a shipped path, and each now carries a
permanent gate that runs against a real database in CI.

- The board's post-read narrowing loop iterated the wrong shape and had never
  executed, so private tasks were visible on the board page and in its counts.
  The narrowing now rides inside the board query as a required authorization
  scope. (`08f42f36`)
- `/dashboard/summary` and `/activity` ignored the caller and could return task
  titles and counts across Accounts. The dashboard and four sibling read paths
  now take the shared authorization scope as a required parameter. (`72258a60`)
- A role-carrying session could mint an Agent bound to a task it could not
  read. (`45e7110a`)
- Report link and own-Report arms compared the wrong column, so an author could
  not link their own Report and a null value did not fail closed. (`aad1894b`,
  `91af25a6`)
- Task creation and movement did not authorize the target Project, and an
  absent task and an unreadable one gave different answers. (`9c177e6a`,
  `f9b7febe`)
- Two selector-form readers failed **open** on a form they did not recognise.
  (`95572530`)
- The day-one connection wizard could not succeed for the person who created
  the deployment: reachable scopes and delegable scopes are now separated and
  answered per authentication kind. (`6e25ae48`)
- An unthrottled per-request session write could exhaust the connection pool
  and answer a server error on the authorization path; it is now one bounded
  single-flight writer with a ceiling and shedding. (`8491557e`)
- Telemetry projection reads and knowledge board reads take the authorization
  scope as a required parameter rather than filtering afterwards.
  (`50e74c1d`, `0b4b779b`)
- A grant on a Project reaches its tasks and Phases through one inheritance
  rule, anchored to the live Project.
- The session brief, which is the bootstrap, demanded `principals:read`, so an
  Agent minted with only task and Report scopes could never bootstrap and every
  work-plane tool refused it. Any credential now compiles its own session
  brief; its Task, Report and Skill content still requires `tasks:read` (or
  `principals:read`) and the caller's grants, and reading other principals
  still requires `principals:read`. (`1118fefa`)
- An Agent minted with no object rule, which is what the approval path, the
  session mint form and `relayhall_agent_mint` produce when no rule is
  requested, bootstrapped and was then refused at the claim of its own bound
  task, so it could do nothing. An empty rule list now reads as read and write
  on the bound task only, within what the parent Connector and Account may do
  there; rules that are named, including a read-only narrowing, are read as
  stored. (`c334177b`)
- The Agent mint ceiling compared a request with grant rows, matching verbs
  exactly, so it was narrower than the check that decides every act. An Account
  that owned the Task's Project, or held only a write grant or a Project grant,
  was refused authority it uses every day. The ceiling was also not checked when
  a request was filed, so a request no one could approve stayed pending. The
  ceiling is now the live check itself, never wider and never narrower, and it
  runs when the request is filed, naming the failing rule. (`785e1eed`)
- `PATCH /tasks/{id}` accepted the internal `executionServiceId` and
  `executionDescriptorVersion` keys and wrote them as the Task's execution
  assignment, so a caller with plain Task write and no `services:invoke` could
  reassign a Task to another Connector, whose Account then gained read access
  through the swapped vehicle, or pin a descriptor version the Connector never
  published, with no descriptor validation and no Warrant check. Both keys are
  now refused by name (`400 SERVER_WRITTEN_FIELD`) on `POST /tasks` and
  `PATCH /tasks/{id}`; the assignment is written only from an
  `executionProfile`. (`7c77fcf3`)
- `PATCH /tasks/{id}` passed the whole request body to the Task write, so a
  caller with plain Task write could set fields only the server should write:
  the Verifier's retry budget (`attemptCount`, `maxRetries`), the review flag
  and history (`needsReview`, `reviewHistory`), the review evidence
  (`completedBy`, `sessionRefs`) and the runtime linkage (`activeAgent`,
  `acpSessionKey`, `discordThreadId`, `lastChecked`, `thinkingAutoEstimated`,
  `autoCreated`). `POST /tasks` also stored five of these keys. Every column of
  a Task is now classified as a request field or as server-written, and a
  live gate reads the table's columns from the database and fails until a new
  column is classified. Both routes refuse any key that names a server-written
  column with `400 SERVER_WRITTEN_FIELD`, and that includes keys the server
  used to drop without saying so, such as `id`, `created` and the lifecycle
  timestamps. `PATCH` passes only request fields to the write. Unknown keys
  are still ignored. (`c3880767`)
- `PATCH /tasks/{id}` with `executionWarrantId: null` and no
  `executionProfile`, on a Task whose execution assignment a Warrant carried,
  dropped the Warrant and carried the assignment on an auto-grant under the
  editor's authority, with no `services:invoke` check. Owner ruling E100
  (option (a)): this is an execution reassignment like any other, so a caller
  without `services:invoke` is now refused `403 WARRANT_DROP_INVOKE_REQUIRED`
  before any write, with a denied audit row, and the Warrant stays. A holder
  of `services:invoke` still swaps the Warrant for an auto-grant, and on a
  Task no Warrant carries the null changes nothing. (`69943b61`)

### Identity and first run

- **One Create identity wizard** for Human, Service and Agent identities, with
  the credential shown exactly once, a purpose field for Service identities,
  and *My connections* opening the same component.
- **First run** — while a deployment has no administrator, the sign-in screen
  offers to create the first administrator Account, transactionally and
  audited; a second attempt is refused. The install password remains as audited
  break-glass, with a banner.

### Knowledge broker

- Owner-plane knowledge configuration with a shipped outbound address policy,
  an assertion signer, published verification keys that carry no private
  material, and sealed knowledge handles. Carriers are refused, never decoded.
  The federated fan-out query that consumes them is not in this release.
- **Knowledge writes through the door** (RB-11 Governor v0) — a new scope,
  `knowledge-contents:write`, and three MCP tools with REST twins:
  `relayhall_knowledge_note_propose`, `_preview` and `_commit`
  (`POST /knowledge-writes/{propose,preview,commit}`). They relay a note to a
  registered source's own write surface with a signed write assertion
  (`rh-knowledge-write-assertion+jwt`) that carries the Account, the verb and
  the Task context the core verified, and return the source's answers unchanged
  — the commit's ref sealed into a handle. RelayHall stores no note content.
  An Agent holds the scope only when its mint names it, inside the parent's
  grants. Every act writes a fail-closed audit row before and after the dial
  (migration 147, `knowledge_write_audit`); the source's refusals pass through
  by name. Owner plane: `knowledgeWriteEndpoint`, with a descriptor `write`
  block. The scope is role-derived like every non-admin scope, so ordinary
  login sessions carry it. Nothing is live until an owner configures a
  write-capable source (card b796067e).
- **Default search scope** (owner ruling E127 (5), card 40e0e542) — a
  knowledge search covers current knowledge by default. A source may declare
  some categories as its archive (`knowledgeSource.archiveCategories`, a
  subset of its declared categories); the core subtracts them from the
  categories it asks that source to search unless the caller opts in with
  `includeArchive` — a REST field, an MCP argument, `knowledge search
  --include-archive` on the CLI and an "Include archive" checkbox on the
  Knowledge page, remembered per Account in the browser. The flag is never
  sent to a source and grants nothing. The coverage record names
  `searchedCategories` and `archive.included`, every MCP answer opens with
  one sentence saying what was searched, and handles from a default search
  cannot open an archive document. Selector contract amendment v1.2 (schema
  sha256 pinned in the core); `POST /knowledge-queries` is now in the OpenAPI
  document and the API reference.
- **Default search scope, review rider** (card 40e0e542) — the scope sentence
  is true in each situation: it says when no consulted source declares an
  archive, and when every source that declares one refused the opt-in. The
  coverage record names those sources in `archive.declaredBy`, the search
  ledger records the opt-in on each fan-out entry, and an "Include archive"
  tick made before the Knowledge page knows the Account is kept and
  remembered.

### Continuous integration

- CI runs in two tiers. The fast tier runs on every push and covers the
  repository and deployment contract, type checking, the mocked suites, the
  frontend build and the accessibility smoke set. The full tier runs on demand
  and covers every gate that needs a real PostgreSQL, every mutation drill and
  every red-proof control. A shape gate requires each gate step to appear
  exactly once across the two workflows, so a gate cannot be dropped or quietly
  duplicated. See [docs/ci.md](docs/ci.md).
- Budgets for a loaded runner. The Task details page suite carries file-wide
  test, hook and wait budgets measured on a one-core starvation drill, and the
  FEAT-A drill that runs it as a baseline allows one run 30 minutes; the
  Agent mint-ceiling parity matrix builds under its own hook budget; the
  mint-ceiling mutation drill reports a run that never reached its declared
  assertions (a hook timeout, a compile error, an unreachable database) as
  INCONCLUSIVE rather than MISS; and the Blueprint examples drill gives each
  fixture migration 900 seconds and names the failure that preceded an
  incomplete cleanup. No assertion changed. (`696f3bb8`)
- Full-tier job budgets. The runner caps a job at 150 minutes (was 75) and the
  six long full-tier jobs declare the same; the document-controls job already
  took 63 minutes on an idle runner and was killed twice when lanes shared the
  host. No gate changed. (dispatcher, 11 Oct 2026)
- Release tags do not run CI. The fast tier's push trigger is now every branch
  except `ci-full/**` and every tag except `v*` (`tags-ignore: ['v*']`), with
  pull requests unchanged; a release tag is placed only after a full-tier green
  on its exact SHA and a green readback, so a run on the tag re-tested a
  deployed commit and took a runner slot. No gate changed. (`2108b6cf`)

### Appearance

- Three built-in Themes — Relay Dark (default), Relay Light and High Contrast —
  with a deployment default and a per-user override, and a WCAG 2.2 AA package
  checked in CI.
- Deployment Appearance: upload-only, metadata-stripped, database-stored brand
  assets behind one validated route, with preview, versions and revert.

### Operations

- A deterministic migration ledger with baseline manifests and fresh-install
  replay proofs, a hardened side-effect-free boot check
  (`RELAYHALL_BOOT_CHECK=1`), release-manifest provenance labels, backup and
  restore helpers, and a self-contained Docker Compose deployment.
- **Build identity on About** (card 6d549392) — About shows the deployed
  frontend and backend builds side by side: version, commit, dirty flag,
  build context and build time, each read from the record the image wrote at
  build time and each shown as Unavailable on its own when missing. A
  `builtAt` with an offset and microseconds (as the release tooling stamps
  it) no longer blanks the panel, a dirty build shows `dirty=true`, differing
  frontend and backend identities are named, and Retry fetches every source
  again. The backend's record is served in the `build` object of `GET /api/`.
  Version and API version are the release version passed at build time as
  `RELAYHALL_RELEASE_VERSION` (`1.0.0-beta.<N>` for release batch N); a build
  without one reads `<package version>+unreleased`. Both images write their
  manifest with one committed writer that fails the build on a malformed
  version. See [docs/build-identity.md](docs/build-identity.md).

### Quality gates

- Terminology gate with an in-CI self-proof; design-token, contrast, theme
  parity, type-scale and brand-asset gates, each with their own self-proof;
  a publication allowlist manifest; residue scanning that fails closed on what
  it cannot decode, with deployment patterns supplied by configuration rather
  than embedded in the published scanner; deployment-safety and publish-gate
  test scripts.

### Verification

- Non-author clean-room verification: the stack deploys from documentation
  alone in a fresh Docker context, migrates to the current ledger tip, and
  passes its hardened boot check.
- Every integrated change carries a cross-family non-author review at its exact
  commit, and the evidence for it.

### Known limitations

Each item carries the identifier of the board item that tracks it.

- Behaviour that appears only under concurrent load has open hardening items:
  connection-pool pressure answering an authorization read with a server error
  (`180030de`), and a task list that returns the whole deployment in one
  response instead of paging (`7104b5c2`).
- The Map's organic layout at large scale is an open area with its own items.
  (`c87d8adf`, `c1f1f7d0`, `943bc78a`, `d7f23707`, `db62e216`, `232dc7b3`)
- Review rounds are owed on parts of the Blueprint engine (`3e36bb05`) and on
  Personality versions (`99ebd2f4`); they close before the release candidate,
  not before this tag.
- Telemetry is received, governed and retained, and the presence projection
  fills Sessions and Stats — but frames are not exported onward to an external
  observability system (`3793117c`) and OpenTelemetry is not received directly
  (`dac2ca71`).
- The knowledge broker ships configuration, outbound policy, signing and sealed
  handles; the federated fan-out query that uses them is not in this release,
  and an owner question on the signing rule is open. (`0b4b779b`, `e21163fc`)
- Groups, grants and Access profiles are administered by the deployment's own
  authority, and directory groups arrive over SCIM with a remote-group
  catalogue. The member, manager and admin lenses — delegated group stewardship
  — are deferred. (`4e159741`, `21a682ca`)
- Non-escalation — that an administrator cannot grant authority they do not
  hold — is enforced by the owner plane and by review; the automatic enforced
  arm on grants, groups and Access profiles is post-v1. (`3e76cfcc`)
- The Audit ledger is real and reachable, and the Audit page is bound to it;
  live accessibility checks still find violations the committed gates miss, all
  of them tracked. (`85f554ef`, `aaee6a54`)
- The *Sessions* label is unqualified vocabulary in a deployment that carries
  both agent sessions and login sessions. (`5045492a`)
- A set of open items records a gate or test that could pass while the property
  it guards is broken — a census a determined author could step around, an
  assertion that measures less than it claims. These are control strength
  rather than known product defects, and they are the substance of the
  hardening walkthrough that gates the release candidate. (`b5d265c3`)
- Known-but-integrated control defects, accepted with the defect named:
  a defeatable settings seed census (`71108f97`), parity coverage that does not
  yet span every board lifecycle status (`c880e757`), a route-family census
  that drops a nested router prefix (`2c000125`), one flat non-object segment
  list (`7a6666d8`), a lexically bypassable authentication-method census
  withdrawn rather than patched again (`d9663db6`), a role-atomicity double
  that proves statement order rather than rollback durability (`1ff5f133`), and
  a brand-gate title rule that is a literal substring test rather than the
  accessible name (`a7923589`).
- After Project-level access, an archived Project still confers visibility on
  its Phases but no longer on its tasks — an open owner decision. (`9f9df4e0`)
- The login session is carried by a `Secure` cookie, so signing in as an
  Account needs HTTPS or `localhost`. Over plain HTTP at a LAN address the
  first-run administrator is created but cannot sign in, and only the
  deployment password works. (`c052915b`)
- No formal external accessibility audit has been performed; the AA package and
  its automated checks are what stand behind the accessibility claim. This one
  is a ratified scope decision rather than an open item (design record
  `9f01ba4b` §10, decision D22).
## [Phase 1] — private

The pre-release milestones, kept for provenance.

### Product

- **Board core** — Tasks (with Subtasks, dependencies, references, an explicit
  review/stuck lifecycle and verifier-owned Subtask completion), Projects with
  typed Resources (repository, environment, workspace, reference — atomic
  replacement, revision + If-Match concurrency, provenance-led migration),
  Reports with archive semantics, Skills (the instruction registry, curated
  starter seeds), Personalities (five built-in defaults plus board-managed
  rows; board-native — external collections are imported by review, and the
  earlier repository-sync surface was removed), Principals and scoped,
  revocable Credentials (`rh_` keys), and an audit-friendly identity model.
- **Authority model** — scopes as `<objects>:<verb>` with `read / write / use /
  invoke / admin` verbs, the `root` sentinel, fail-closed scope mapping for
  unmapped routes, and management gates on every registry mutation.
- **Surfaces** — dashboard GUI, `relayhall` CLI, REST with OpenAPI, and a
  stdio MCP server, kept in deliberate parity.
- **Operations** — deterministic migration ledger with baseline manifests and
  fresh-install replay proofs, a hardened side-effect-free boot check
  (`RELAYHALL_BOOT_CHECK=1`), release-manifest provenance labels, and a
  self-contained Docker Compose deployment.

### Quality gates

- Terminology gate with an in-CI self-proof; design-token existence gate with
  an in-CI self-proof; publication allowlist manifest; residue scanning with
  deployment patterns supplied by configuration rather than embedded in the
  published scanner; deployment-safety and publish-gate test scripts.

### Verification

- Non-author clean-room verification: the stack deploys from documentation
  alone in a fresh Docker context, migrates to the current ledger tip, and
  passes its hardened boot check; documentation gaps found by that exercise
  are tracked and repaired before the first public release.
