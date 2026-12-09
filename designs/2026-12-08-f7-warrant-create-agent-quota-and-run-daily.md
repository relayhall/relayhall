# F7 Quota Follow-Up (`[V-200]`): `warrant.create` `agentQuota` Support and `run_daily` Enforcement at the Warrant Mint Door

**Status:** Draft for Owner Sign-Off (`0` runtime code changes in this commit)  
**Scope / Tracking:** `5908f92c` `F7` (`2087606`, `2087607`), `[V-200]`  
**Baseline:** `origin/main` (`86ab6321`)

---

## 1. Problem Statement & Current Code Bindings

`F7-QUOTA S3` (`5908f92c`) added `agentQuota` on Warrants and `run_daily` standing checks at Warrant-backed mints across direct creation, Blueprint setup, and `warrant.edit`. Two asymmetric gaps remain between the direct Warrant/Blueprint paths and the change-request / Warrant-mint doors:

### 1.1 Part A (`2087606`): `warrant.create` Change Requests Reject `agentQuota`

| Surface / File | Current Binding | Status |
|---|---|---|
| Direct Warrant creation (`POST /warrants`) | `backend/src/routes/warrants.ts:312-333`, `backend/src/services/WarrantService.ts:107-117, 331, 389, 549, 580` (`creationAgentQuota`) | Supported (`agentQuota` validated; raises above default require `isRoot` or `administrator`) |
| Blueprint workflow Warrant creation | `backend/src/routes/blueprints.ts:105`, `backend/src/services/BlueprintSetupService.ts:31, 43` (`CREATE_WARRANT_FIELDS`) | Supported |
| In-place Warrant edit (`warrant.edit`) | `backend/src/services/AuthorityEditExecutor.ts:91, 406-412, 835-846, 1017-1027, 1947` (`agentQuotaMove`) | Supported (both direct edit and `warrant.edit` change request) |
| Filed `warrant.create` change requests | `backend/src/services/ChangeRequestService.ts:558-561` (`WARRANT_CREATE_FIELDS`) | **Missing `agentQuota`**; `resolveWarrantCreate` (`:2744`) calls `onlyKeys(...)` and refuses `agentQuota` with `422 INVALID_ACCESS_REQUEST` (`UNKNOWN_FIELD`) |
| `warrant.create` narrowing & standing | `backend/src/services/ChangeRequestService.ts:563` (`WARRANT_NARROWABLE`), `:4537-4577` (`narrowed`), `:5123-5131` (`applyDecided`) | **Missing `agentQuota` narrowing**; `applyDecided` (`:5127`) passes `isRoot: deciderStanding === 'root'` without `administrator: deciderStanding === 'administrator'` |
| MCP & Hub surfaces | `backend/src/mcp/registry.ts:5588` (`relayhall_access_request` description, `MODEL_FACING_TEXT_DIGEST` pinned in `backend/src/__tests__/c4McpPostureGate.test.ts`), `frontend/src/components/approvals/ChangeRequestDetail.tsx` | Needs schema/description sync (with digest re-pin) and Hub/drawer rendering + narrowing support |

### 1.2 Part B (`2087607` / `[V-200]`): `run_daily` Evaluation at `WarrantService.mintUnderWarrant`

| Component | Current Binding | Observed Behavior |
|---|---|---|
| Mint-door check | `backend/src/services/WarrantService.ts:1107-1116` | Evaluates `quotaResolver.limit(input.actingPrincipalId, 'run_daily', client)` and `runDailyStanding(input.actingPrincipalId, client)` under `SELECT 1 FROM principals WHERE id = $1::uuid FOR NO KEY UPDATE` |
| Effective limit lookup | `backend/src/services/QuotaResolver.ts:187-192, 200-209` (`agentQuotaOf`) | Reads `w.agent_quota` **only** when `p.kind = 'agent'` (`JOIN warrants w ON w.id = p.minted_under_warrant_id`). Because `input.actingPrincipalId` is a Connector (`kind = 'service'`) and Agents cannot mint (`AZ-28`, `backend/src/routes/delegation.ts:207`), `agentQuotaOf` always returns `null` during mint |
| Counting query | `backend/src/services/QuotaResolver.ts:273-274` (`RUN_DAILY_COUNT_SQL`) | Counts `principals WHERE parent_principal_id = $1::uuid AND kind = 'agent' AND created_at > NOW() - INTERVAL '24 hours'` |
| Refusal auditing | `backend/src/services/WarrantService.ts:1110-1115` | Throws `WarrantError(429, 'RUN_RATE_EXCEEDED', ...)` after calling `recordQuotaRefusal('run_daily', 'RUN_RATE_EXCEEDED')`, without recording a denied `agent.mint` audit row inside the transaction |

**Key Observations on `[V-200]`:**
1. **Lock ordering vs limit check:** `WarrantService.ts:1107` calls `quotaResolver.limit(input.actingPrincipalId, 'run_daily', client)` *before* locking `principals WHERE id = $1::uuid FOR NO KEY UPDATE` (`:1108`). If a concurrent request modifies the principal's override while `mintUnderWarrant` is unserialized on line `1107`, the `limit !== null` branch check runs outside the principal row lock.
2. **`agentQuota.run_daily` semantics:** Today, storing `{ run_daily: N }` on a Warrant's `agent_quota` only resolves via `QuotaResolver` for the minted *Agent* (`p.kind = 'agent'`), which can never mint child Agents (`AZ-28`, `delegation.ts:207`). Thus `w.agent_quota.run_daily` is read-only metadata in `GET /principals/:id/quotas` (`QuotaOverrideService`) and never constrains how many Agents the Connector mints under that Warrant, unless explicitly enforced at the Warrant mint door or ruled non-applicable on `agentQuota`.
3. **Approval-collect & Session-mint parity:** `POST /delegation/agent-mints` via `approval` / `collect` (`delegation.ts:186, 350`) and `sessionMint` (`delegation.ts:326`) do not share `run_daily` standing checks; `run_daily` lives exclusively on `WarrantService.mintUnderWarrant` (`QuotaResolver.ts:33`).

---

## 2. Proposed Specification

### 2.1 `warrant.create` with `agentQuota` (`2087606`)

1. **Filing (`ChangeRequestService.ts`):**
   - Add `'agentQuota'` to `WARRANT_CREATE_FIELDS` (`ChangeRequestService.ts:558-561`).
   - Any authenticated filer within `warrant.create` standing may prepare a request carrying `agentQuota` (including values above deployment defaults). `resolveWarrantCreate` (`:2769`) validates bounds and known enforced keys via `WarrantService.previewCreate(..., { isRoot: true })` (keeping `QuotaOverrideError` / `WarrantError` codes: `UNKNOWN_FIELD`, `QUOTA_OVERRIDE_INVALID`, `QUOTA_OVERRIDE_OUT_OF_BOUNDS`, `QUOTA_NOT_ENFORCED`) without requiring administrator standing at *filing* time.
   - Canonicalize `spec.agentQuota = prepared.agentQuota` when non-empty (or omit when `{}` so legacy snapshots remain invariant).

2. **Deciding & Narrowing (`ChangeRequestService.ts` + `AuthorityEditExecutor.ts`):**
   - Add `'agentQuota'` to `WARRANT_NARROWABLE` (`ChangeRequestService.ts:563`).
   - In `narrowed` (`ChangeRequestService.ts:4537-4576`), validate `edit.agentQuota` via `admissibleAgentQuota`, then apply `agentQuotaMove` per-key using the existing narrowing invariant from `AuthorityEditExecutor.ts:406`: a decider may keep or lower any key's effective limit (including setting a lower integer cap on an unlimited quota) and may never raise any key above `requested.agentQuota` (or deployment default when `requested` omitted that key), failing with `422 EDIT_ONLY_NARROWS`.
   - In `applyDecided` (`ChangeRequestService.ts:5126-5129`), pass **`administrator: deciderStanding === 'administrator'`** alongside `isRoot: deciderStanding === 'root'` to `warrantService.create(...)`.
   - Enforce the `F7-QUOTA` administrator rule before `WarrantService.create` inserts: if `agentQuotaRaises({}, approved.agentQuota ?? {})` is non-empty and `deciderStanding !== 'root' && deciderStanding !== 'administrator'`, refuse with `403 QUOTA_RAISE_NEEDS_ADMINISTRATOR` (`stepUp` unconsumed when checked pre-consume, or rolled back inside `applyDecided` if validated atomically).

3. **Surfaces (`mcp`, `frontend`, `docs`):**
   - Update `relayhall_access_request` description/schema (`backend/src/mcp/registry.ts`) and re-pin `MODEL_FACING_TEXT_DIGEST` in `backend/src/__tests__/c4McpPostureGate.test.ts` (explicit declared review event).
   - Render `agentQuota` in `ChangeRequestDetail.tsx` and support narrowing/display in the Approvals Hub drawer (`cliHandoff` continues to support `warrant.create` through the drawer fields).

### 2.2 `run_daily` Enforcement at the Warrant Mint Door (`2087607` / `[V-200]`)

1. **Row Lock Before Effective Limit Read (`WarrantService.ts:1107-1116`):**
   - Lock the minting Connector's row (`SELECT 1 FROM principals WHERE id = $1::uuid FOR NO KEY UPDATE`) **first** inside the `BEGIN` transaction before reading `quotaResolver.limit(input.actingPrincipalId, 'run_daily', client)` and `runDailyStanding(input.actingPrincipalId, client)`, preserving the lock ordering invariant (`principals` before `warrants`) so override updates and concurrent Warrant mints serialize strictly without `read-then-lock` skew.
2. **Scoped Warrant `run_daily` Ceiling Option (Pending Owner Choice in §4):**
   - When `warrant.agent_quota.run_daily` is set on the target Warrant, decide whether it acts strictly as the minted Agent's inherited `QuotaResolver` rung (current `QuotaResolver.ts:187-192`) *or* additionally caps `run_daily` mints under that Warrant (e.g. `MIN(connector_limit, warrant_agent_quota_run_daily)` counted over the Connector or over `principals.minted_under_warrant_id = $warrantId`).
3. **Audit Record on `RUN_RATE_EXCEEDED`:**
   - Decide whether a `429 RUN_RATE_EXCEEDED` refusal at `WarrantService.mintUnderWarrant` writes a denied `agent.mint` audit row (outside the rolled-back transaction via a post-rollback / independent pool insert, consistent with `ApprovalService` refusal audit discipline) carrying `runDailyRefusalDetail(runs)` (`quota`, `limit`, `used`, `window`, `source`).

---

## 3. Verification & Test Plan

- **Unit tests:**
  - `ChangeRequestService`: filing `warrant.create` with valid/invalid/raised `agentQuota` under non-admin and admin filers; narrowing `agentQuota` down vs widening refusal (`EDIT_ONLY_NARROWS`); `applyDecided` passing `administrator: true` vs non-admin decider `403 QUOTA_RAISE_NEEDS_ADMINISTRATOR`.
  - `WarrantService` / `QuotaResolver`: lock acquisition ordering & `runDailyStanding` boundary (`used == limit - 1` succeeds; `used == limit` throws `429 RUN_RATE_EXCEEDED` with `runDailyRefusalDetail`).
- **Live PostgreSQL suites:**
  - Extend `quotaWarrantBlueprintLive.test.ts` and `changeRequestTargetsLive.test.ts` covering `warrant.create` + `agentQuota` across REST, MCP, CLI, and Session Hub decide, plus concurrent `mintUnderWarrant` race at `used = limit - 1` verifying `1` mint succeeds and `1` refuses `429 RUN_RATE_EXCEEDED`.
- **MCP Digest Gate:**
  - Re-derive `MODEL_FACING_TEXT_DIGEST` via `c4McpPostureGate.test.ts` if `relayhall_access_request` description changes.

---

## 4. Open Questions for Owner Sign-Off (`[V-200]`)

1. **Role of `warrant.agent_quota.run_daily`:** Because minted Agents (`kind = 'agent'`) are barred from minting by `AZ-28` (`routes/delegation.ts:207`), `warrant.agent_quota.run_daily` currently cannot constrain child mints by the Agent. Should:
   - *(a)* `warrant.agent_quota.run_daily` **additionally** act as a per-Warrant `run_daily` cap enforced inside `WarrantService.mintUnderWarrant` (counting `minted_under_warrant_id = $warrantId` in the last 24h under the Warrant `FOR UPDATE` lock), or
   - *(b)* `warrant.agent_quota` reject `run_daily` (`QUOTA_NOT_ENFORCED` / inadmissible on `agentQuota`), reserving `run_daily` overrides solely for Connectors (`PUT /principals/:connectorId/quotas/run_daily`)?
2. **Pre-step-up vs Transaction-time `QUOTA_RAISE_NEEDS_ADMINISTRATOR`:** Should `approvals` refuse a non-administrator trying to approve a `warrant.create` with a raised `agentQuota` **before** consuming step-up, matching `warrant.edit` (`AuthorityEditExecutor.ts:1017-1027`)?
3. **Denied Audit Row on `RUN_RATE_EXCEEDED`:** Should `mintUnderWarrant` record a denied `agent.mint` audit row on `429 RUN_RATE_EXCEEDED` before returning `429`?
