# Tools — Design Specification and Shipped Contract

**Status:** Design revision (`v1.2`, card `2bc7b303` `[2085114]`, addressing `P-2992` / `E746` / `E966–E977`) reconciled with shipped Core `v1.5` (migration `207_tool_registry.sql`, `E1033` / `E1053` / `AZ-A12`) and `v1.6` (migration `212_tools_page_v1_6.sql`, `E1127–E1134` / `E1149`).

RelayHall exposes a unified **Tools** surface (`/tools`, `/api/tools`, `relayhall tool`, and read-only MCP introspection) so humans, operators, and agents can inspect every runnable operation in one place without blurring Skill instructions, Plugin processes, bare URLs, or Connector execution authority.

---

## 1. Revision Lineage (`v1.1` → `v1.2` → Shipped `v1.5` / `v1.6`)

1. **`v1.1` (`0bddacdd`, 6 Nov 2026) was NOT ratified (`E746`).**
   - `v1.1` proposed four origins (`builtin_operation`, `service_tool`, `plugin`, `external_endpoint`), a standalone `tool_registry` table with per-tool `is_enabled` switches, and direct external endpoint registration.
   - Owner rulings **E746** and **E966–E977** (`P-2992`, 21–22 Nov 2026) retired that model and mandated **v1.2** on card `2bc7b303` `[2085114]`.
2. **`v1.2` Architectural Rulings (`P-2992`, `E967–E973`).**
   - **Two runnable origins only (`E968`):** A Tool is one runnable unit — either a built-in board operation (`builtin_operation`) or a declared Connector unit (`connector_unit`). **Plugins and bare HTTP endpoints are NOT Tools.**
   - **Dispatch-preparing outbound calls only (`E969`, `E970`):** RelayHall Core never executes external tool code directly and never calls arbitrary external endpoints. Core makes only dispatch-preparing coordination calls — **work webhooks, health probes, and unit-discovery sync** — to a registered **Connector container** (`services.kind = 'connector'`).
   - **Single Connector gate (`E973`):** There is no per-unit `tool_registry` table and no per-unit `is_enabled` switch. All enablement and authorization attach at the **Connector** level.
3. **Shipped Amendments (`v1.5` `E1033`/`E1053`/`AZ-A12`, `v1.6` `E1127–E1134`).**
   - **`v1.5` (`207_tool_registry.sql`):** Replaced `tool_registry` with Connector-keyed `connector_tool_settings` (`is_enabled` unit-dispatch switch only — `E1033` Q5), singleton `tool_registry_settings` (local-only Tool Managers Group), `skill_tool_links`, and four `tool.*` change-request targets (`TL1–TL4`). Per `AZ-A12`, `'tool'` is admitted as a Connector-keyed grant `resource_type` (`resource_id = services.id`) intersected cleanly with `'service'` grants — no per-unit grant rows exist.
   - **`v1.6` (`212_tools_page_v1_6.sql`):** Added the canonical 8 Tool Areas (`TOOL_AREAS`), built-in area audience gating (`tool_area_audiences`, `tool_area_audience_members`), include-only Connector sharing (`connector_tool_settings.audience_mode`, `connector_tool_shares`), human-readable built-in metadata (`BUILTIN_TOOL_HUMAN_METADATA`) keeping model-facing `MCP_TOOLS` unchanged (`E1129`), and the guided `"Add tool"` flow (`POST /api/tools/connectors`).

---

## 2. Canonical Tool Model (`E968`)

Only two `origin` values exist on `/api/tools`:

| Origin | Source of truth | What is listed | Enablement & Access Boundary |
|---|---|---|---|
| `builtin_operation` | Live `MCP_TOOLS` + `BUILTIN_TOOL_HUMAN_METADATA` | Every RelayHall MCP operation (`plane`, `effect`: `read` \| `change` \| `session`, `requiredScope`, `inputSchema`, human summary, CLI & MCP examples) | Always structurally enabled (`isEnabled: true`); gated per caller by area audience (`TOOL_AREA_RESTRICTED`), bootstrap, plane, scope, and underlying route/object authorization |
| `connector_unit` | Published Connector `services` (`kind = 'connector'`, `status <> 'retired'`) + current `service_descriptor_versions.descriptor.units[]` | Declared runnable units (`unitRef`, `kind` in `template \| workflow \| flow \| graph \| agent`, `title`, `summary`, `area`, `roles`, `inputs`, `schemaOrigin`: `declared \| discovered`) | Gated per Connector via `connector_tool_settings` (`is_enabled`, `audience_mode`, `owner_principal_id`), `connector_tool_shares`, and `'service'`/`'tool'` grants |

**Explicitly NOT Tools:**
- **Plugins** (`services.kind = 'plugin'` / `rh.plugin/1` UI or telemetry modules) never appear as Tools and cannot be dispatched via execution profiles.
- **Bare endpoints / raw URLs** are refused on `POST /api/tools/connectors` with `422 BARE_URL_TOOL_FORBIDDEN`. Every external tool must be wrapped in a Connector Service.
- **Legacy `descriptor.tools[]`** declarations on older descriptors remain read-only metadata (`legacyListedTools` entries with `status: "listed_not_runnable"`) and can never be selected or dispatched.

### Human Metadata Separation (`E1129`)

`backend/src/mcp/toolHumanMetadata.ts` (`BUILTIN_TOOL_HUMAN_METADATA`) supplies dashboard, REST, and CLI users with `area`, `humanTitle`, `humanSummary`, `humanLongDescription`, `permissionLabel`, `cliExample`, and `mcpExample`. Model-facing `MCP_TOOLS` descriptions and `INSTRUCTIONS` are never altered by human metadata; `/tools` (`?dev=1`) lets operators toggle between plain-language titles and raw wire names/schemas.

---

## 3. Dispatch-Preparing Outbound Boundary (`E969`, `E970`)

RelayHall Core remains an identity-propagating orchestration board. When interacting with external runners:
- **Work delivery (`webhook` / `poll`):** Connectors configure `deliveryMode` and SSRF-validated `deliveryEndpoint` (`validateOutboundConnectorUrl`, refusing private/loopback/link-local/inline-credential URLs with `422 OUTBOUND_URL_REJECTED` unless explicitly permitted in non-production harnesses). Outbound webhooks carry signed identifiers (`X-RelayHall-Signature`), never secrets or task execution payloads.
- **Health probes:** Health seats (`health`) track Connector liveness without executing user work payloads.
- **Unit discovery sync (`POST /api/tools/connectors/:serviceId/refresh`):** Checks caller `service:read` + Connector visibility, emits a `service.units_sync_requested` feed event (`object_type = 'service'`) and webhook doorbell (`?wake=3`), and writes audit `tool.connector.refresh`. The Connector runtime responds asynchronously by pulling the sync request and publishing an updated immutable descriptor version (`service_descriptor_versions`).

---

## 4. Schema Contract (`207` + `212`)

1. **`connector_tool_settings` (Connector-level unit-dispatch gate)**
   - `service_id UUID PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE`
   - `is_enabled BOOLEAN NOT NULL DEFAULT FALSE`
   - `audience_mode TEXT NOT NULL DEFAULT 'restricted' CHECK (audience_mode IN ('restricted', 'everyone'))`
   - `owner_principal_id UUID NULL REFERENCES principals(id) ON DELETE SET NULL`
   - `revision UUID`, `updated_by_principal_id`, `updated_at`
   - DB trigger `relayhall_connector_tool_owner_shape()` ensures `owner_principal_id` (when non-null) references an active human Account (`NOT legacy_identity AND parent_principal_id IS NULL`) or an active Group principal.

2. **`connector_tool_shares` & `tool_area_audience_members`**
   - `connector_tool_shares(id, service_id, subject_type IN ('account','group'), subject_id, added_by_principal_id, created_at)` unique on `(service_id, subject_type, subject_id)`.
   - `tool_area_audiences(area PRIMARY KEY, audience_mode IN ('everyone','restricted') DEFAULT 'everyone', revision, updated_by_principal_id, updated_at)` seeded for all 8 canonical areas.
   - `tool_area_audience_members(id, area, subject_type IN ('account','group'), subject_id, added_by_principal_id, created_at)`.
   - Shared trigger `relayhall_tool_audience_subject_shape()` enforces that `'account'` points to an active non-legacy unparented human Account and `'group'` points to an active Group principal.

3. **`tool_registry_settings` (singleton Tool Managers Group)**
   - `id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE)`
   - `manager_group_principal_id UUID NULL REFERENCES principals(id) ON DELETE SET NULL`
   - DB trigger `relayhall_tool_manager_group_shape()` requires an active **local-only** Group (`identity_provider_id IS NULL AND external_group_ref IS NULL`). Directory-bound SSO groups are refused (`422 INVALID_MANAGER_GROUP`).

4. **`skill_tool_links` (advisory Skill associations)**
   - Links a Skill (`skill_id` FK `skills(id)` ON DELETE CASCADE) to **exactly one** target via `CHECK skill_tool_links_target_xor`: either `(service_id, unit_ref)` or `(builtin_name)` (plus optional `relation_note`, truncated to 512 chars).
   - Partial unique constraints prevent duplicates per `(skill_id, service_id, unit_ref)` and `(skill_id, builtin_name)`.

---

## 5. Canonical Tool Areas and Area Audiences (`E1128`, `E1131`, `E1149`)

Every built-in operation belongs to one of 8 canonical areas (`TOOL_AREAS`):
`tasks`, `knowledge`, `blueprints`, `projects`, `phases`, `access`, `telemetry`, `rest`.
Connector descriptor `units[]` default to `rest` unless an explicit `area` in `TOOL_AREAS` is declared.

- All 8 areas default to `audience_mode = 'everyone'`.
- Administrators (`isAdminSession`) may set an area to `'restricted'` via `PUT /api/tools/areas/:area/audience` with at least one active Account or Group (`400 EMPTY_AREA_AUDIENCE` if empty).
- **MCP runtime gate (`isMcpToolAreaAllowed` in `backend/src/mcp/server.ts`):** When a built-in MCP tool's area is `'restricted'`, callers outside the configured audience (evaluated over the human principal resolved from the actor/delegation chain, or `root`) fail closed with `403 TOOL_AREA_RESTRICTED`.
- **Startup exemptions (`E1149`):** `relayhall_principal_whoami` is never blocked by area restrictions, and `relayhall_brief_compile` with `session: true` (and no `taskId`/`phaseId`/`projectId`) is never blocked so session bootstrap always succeeds. Task, Phase, and Project briefs map to `tasks`, `phases`, and `projects` respectively.

---

## 6. Visibility, Sharing, Grants, and Unit-Dispatch Enforcement (`E1033` Q5, `AZ-A12`, `E1131`)

### Catalog Read Intersection (`visibleConnectorServiceIds`)

A Connector (`kind = 'connector'`, `status <> 'retired'`) is visible to an actor only if **all** of the following hold:
1. Caller has `service:read` authorization on the Connector (`authorizationRepository.authorizedIds(actor, 'service', ..., 'read')`).
2. **And** at least one holds:
   - Caller holds `tool:read` or `tool:write` on `serviceId`, **or**
   - Connector has `visibility_tier = 'unrestricted'` **and** is shared with the actor via `isConnectorSharedWithActor` (`audience_mode = 'everyone'`, or actor is/owns `owner_principal_id`, or actor/active-Group appears in `connector_tool_shares`).
3. Visibility tier still enforces `connectorVisibilityTierAllowed` (owner, creator, `services.principal_id`, `'tool'`/`'service'` grants, or assigned Task role participation). Unreadable Connectors are concealed as `404 TOOL_NOT_FOUND`.

### Unit-Dispatch Gate (`assertConnectorRunnable`) vs. Task Claims (`E1033` Q5)

`connector_tool_settings.is_enabled` (default `FALSE`; absent settings row resolves `FALSE`) governs **unit dispatch only**. It is **never** called inside `TaskManagerDB.claimTask` or `TaskOrchestrationService.claimReadyTask` — disabling unit dispatch on a Connector never interrupts ordinary Task claims or runs.

When assigning or validating a Connector unit (`executionProfile.unitRef`, `TaskRoleProfileService`, `BlueprintSetupService`), `assertConnectorRunnable` enforces in order:
1. Connector exists (`404 SERVICE_NOT_FOUND`).
2. `connector_tool_settings.is_enabled === true` (`403 CONNECTOR_TOOL_DISABLED`).
3. `services.status === 'published'` (`409 SERVICE_NOT_PUBLISHED`).
4. When `actor` is present:
   - `isConnectorSharedWithActor` holds (`403 CONNECTOR_TOOL_NOT_SHARED`).
   - Caller holds `(tool:use OR tool:write OR service:invoke OR service:use)` on `serviceId` **AND** `services:invoke` credential scope (`403 TOOL_ACCESS_DENIED`).
5. `unitRef` exists in `current_descriptor_version.units[]` (`422 UNIT_NOT_IN_DESCRIPTOR`).

Connector-scoped `'tool'` grants (`AZ-A12`, `grants.resource_id = serviceId` on a `kind = 'connector'` Service) and `'tool'` ownership (`GROUP_OWNABLE_TYPES` / `STEWARD_GRANT_RESOURCE_TYPES`) share this single Connector identity — zero per-unit grant rows exist.

---

## 7. Governance, Step-Up, Change Requests (`TL1–TL7`), and Skill Links

### Authority Tiers
- **Administrators (`root` / `admin` login session):** Full management of `tool_registry_settings` (`manager-group`), area audiences (`TL7`), Connector owner transfer (`TL3`), guided Connector registration (`TL5`), unit-dispatch switches (`TL1`/`TL2`), and Connector sharing (`TL6`).
- **Local Tool Managers Group (`tool_registry_settings.manager_group_principal_id`):** Active human members of the configured active local-only Group may inspect manager-group settings, add guided Connectors (`TL5`), toggle unit-dispatch enablement (`TL1`/`TL2`), decide `tool.connector.enable` / `tool.connector.disable` change requests (`admitsToolManagerGroup: true`, `decider_standing = 'tool-manager'`), and manage Connector shares (`TL6`).
- **Connector Tool Owner (`connector_tool_settings.owner_principal_id`):** Active human Account or members/managers of an owning Group may inspect and configure `connector_tool_shares` (`TL6`) for that Connector.

### Human Acts & Change-Request Targets

Bearer credentials calling mutating routes `TL1–TL7` are refused `403 BEARER_ACT_REQUIRES_SESSION`:

| Act | Target / Route | Seam | Authority & Step-Up | Audit Action |
|---|---|---|---|---|
| `TL1` | `POST /api/tools/connectors/:serviceId/enable` / CR `tool.connector.enable` | Login session + step-up **or** fileable CR (`selfDecision: admin_step_up_only`) | Admin or Tool Managers Group | `tool.connector.enable` |
| `TL2` | `POST /api/tools/connectors/:serviceId/disable` / CR `tool.connector.disable` | Login session + step-up **or** fileable CR (`selfDecision: admin_step_up_only`) | Admin or Tool Managers Group | `tool.connector.disable` |
| `TL3` | `PUT /api/tools/connectors/:serviceId/owner` / CR `tool.connector.owner` | Login session + step-up **or** admin-filed CR (`admin_step_up_only`, `caseDPrincipalFields/GroupFields`) | Root / Administrator | `tool.connector.owner` |
| `TL4` | `PUT /api/tools/settings/manager-group` / CR `tool.manager_group.set` | Login session + step-up **or** admin-filed CR (`targetId: 'tool-registry-settings'`) | Root / Administrator | `tool.manager_group.set` |
| `TL5` | `POST /api/tools/connectors` | Stored login session + step-up (`tool.connector.create`, `not_by_nature`) | Admin or Tool Managers Group | `tool.connector.create` |
| `TL6` | `PUT /api/tools/connectors/:serviceId/shares` | Stored login session + step-up (`tool.connector.share`, `not_by_nature`) | Owner, Tool Manager, or Admin | `tool.connector.share` |
| `TL7` | `PUT /api/tools/areas/:area/audience` | Stored login session + step-up (`tool.area.audience`, `not_by_nature`) | Root / Administrator | `tool.area.audience` |

### Guided `"Add Tool"` Registration (`POST /api/tools/connectors`)

Guided creation registers a Connector Service in `published` status with `runtimeMode: 'direct'`, `deliveryMode` (`poll` or `webhook` with SSRF-checked `endpointUrl`), optional initial `units[]`, optional `issueCredential`, and initial `connector_tool_settings` pinned to **`is_enabled = FALSE`** and **`audience_mode = 'restricted'` (0 shares)** — enforcing safe-by-default onboarding before anyone shares or enables unit dispatch.

### Skill-to-Tool Links (`skill_tool_links`)

Managed strictly over REST/CLI (`POST`/`DELETE /api/tools/connectors/:serviceId/units/:unitRef/skills/:skillId` and `/builtins/:builtinName/skills/:skillId`), requiring Skill `write` authority and readable Tool visibility, and recording `tool.skill.link` / `tool.skill.unlink` audit rows. Link mutations stay **off MCP** (`E1053` / `E537`).

---

## 8. Surface Reference (REST, CLI, MCP, UI)

### REST (`/api/tools`)
- `GET /api/tools` — Query filters: `origin`, `area`, `effect`, `service`, `skill`, `enabled`, `q` (`Cache-Control: private, no-store`)
- `GET /api/tools/:idOrSlug` — Built-in name, Connector UUID/slug, or `connector:<slug|id>:<unitRef>`
- `GET /api/tools/areas` · `PUT /api/tools/areas/:area/audience`
- `GET /api/tools/settings/manager-group` · `PUT /api/tools/settings/manager-group`
- `POST /api/tools/connectors`
- `POST /api/tools/connectors/:serviceId/enable` · `POST /api/tools/connectors/:serviceId/disable`
- `PUT /api/tools/connectors/:serviceId/owner`
- `GET /api/tools/connectors/:serviceId/shares` · `PUT /api/tools/connectors/:serviceId/shares`
- `POST /api/tools/connectors/:serviceId/refresh`
- `POST|DELETE /api/tools/connectors/:serviceId/units/:unitRef/skills/:skillId`
- `POST|DELETE /api/tools/builtins/:builtinName/skills/:skillId`

### CLI (`relayhall tool`)
- `relayhall tool list [--origin …] [--area …] [--effect …] [--service …] [--skill …] [--enabled true|false] [--q …] [--dev] [--json]`
- `relayhall tool get <id_or_slug> [--dev] [--json]`
- `relayhall tool area list` · `relayhall tool area set-audience <area> --mode everyone|restricted [--account …] [--group …]`
- `relayhall tool shares get <service_id>` · `relayhall tool shares set <service_id> --mode restricted|everyone [--account …] [--group …]`
- `relayhall tool add <slug> --name … --description … [--area …] [--delivery-mode poll|webhook] [--endpoint-url …] [--unit-ref … --unit-title …]`
- `relayhall tool enable <service_id>` · `relayhall tool disable <service_id>` · `relayhall tool set-owner <service_id> [--owner <uuid> | --clear-owner]`
- `relayhall tool manager-group [<group_id> | --clear]`
- `relayhall tool refresh <service_id>`
- `relayhall tool link-skill --skill <uuid> (--builtin <name> | --service <uuid> --unit-ref <ref>) [--note …]` · `relayhall tool unlink-skill …`

### MCP (Read-Only Introspection Only)
- `relayhall_tool_list` (`origin`, `service`, `skill`, `enabled`, `q`, paging)
- `relayhall_tool_get` (`idOrSlug`, `response_format`)
Both return outputs through `markToolResultUntrusted` (`backend/src/mcp/toolResultBoundary.ts`) and conceal unreadable Connectors as not found.

### Dashboard UI
- `/tools` (`ToolsPage`) — 8-area directory with search, origin/area/effect/permission/enabled filters, `?dev=1` wire view, guided Add Tool wizard (`AddToolWizardModal`), and area audience editing (`ToolAreaAudienceDialog`).
- `/tools/:idOrSlug` (`ToolDetailPage`) — Parameter schemas, copyable CLI/MCP snippets, one-click prefilled Task creation link for Connector units, unit refresh button, Connector sharing (`ToolSharingPanel`), Skill links (`SkillToolLinksSection`), and Permission Map link (`OpenInAccessMapLink`).
- `/admin/tools` (`AdminToolsPage`) — Administrator & Tool Managers Group governance console (manager-group assignment, Connector enable/disable toggles, owner transfer, share management, area audiences, and guided Connector creation, wired to `StepUpDialog`).
