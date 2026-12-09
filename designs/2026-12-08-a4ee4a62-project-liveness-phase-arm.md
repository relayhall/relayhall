# Project Liveness on the Inherited-Visibility Arm (`9f9df4e0` / `a4ee4a62` — Owner `E110` Sitting)

**Status:** Draft for Owner `E110` Sitting (`0` runtime code changes in this commit)  
**Baseline:** `origin/main` (`86ab6321`)

---

## 1. Executive Summary

`Task` visibility inheritance already requires its enclosing `Project` to be **live** (`p.status = 'active'`), not merely non-null (`66281121` finding 1). By contrast, `Phase` visibility inheritance in `AuthorizationRepository.ts` currently inherits `p.visibility` unconditionally without checking `p.status = 'active'` in either the in-memory `mapResource('phase')` mapper, the `findResource('phase')` point query, or the `sqlResource('phase')` list/point predicate (`accessMapV2RequirementsLive.test.ts:333` explicitly notes `(phase has no inheritanceAnchor)`).

Archiving a `shared` / `public` / `default` Project (`projects.status = 'archived'`) therefore immediately revokes inherited read access on its **Tasks**, while continuing to expose its **Phases** through inherited visibility.

---

## 2. Exact Current Code Bindings

### 2.1 `Task` Reference Implementation (Live Project Required)

| Layer | Location | Exact Implementation |
|---|---|---|
| In-memory point/hydrator mapper | `backend/src/services/AuthorizationRepository.ts:129-167` | `const inheritedProjectId = row.project_id && row.project_status === 'active' ? String(row.project_id) : null;` (`:130-131`); sets `inheritedVisibility` to `row.project_visibility ?? null` only when `inheritedProjectId` is non-null (`:159-161`). Comment `:153-157`: "`status = 'active'` is the test, not `<> 'archived'`, so a status value added later confers nothing until someone decides it should." |
| SQL point fetch | `backend/src/services/AuthorizationRepository.ts:272-290` | Selects `p.visibility AS project_visibility, p.status AS project_status` (`:280`) via `LEFT JOIN projects p ON p.id = t.project_id` (`:287`). |
| SQL `sqlResource` shape | `backend/src/services/AuthorizationRepository.ts:371-406` | Declares `inheritedVisibility: 'p.visibility'` (`:389`) and `inheritanceAnchor: "t.project_id IS NOT NULL AND p.status = 'active'"` (`:400`). |
| In-memory visibility arm | `backend/src/services/AuthorizationService.ts:799-814` | Independently evaluates `visibleToAuthenticated(resource.visibility)` (`:808`) and `!resource.restrictedAccess && visibleToAuthenticated(resource.inheritedVisibility)` (`:811`). |
| SQL visibility arm | `backend/src/services/AuthorizationService.ts:898-915` (`visibilityArms`) | When `resource.inheritedVisibility` is present (`:909`), prepends `(${resource.inheritanceAnchor}) AND ` (`:911`) before `NOT (${resource.restrictedAccess}) AND ${resource.inheritedVisibility} IN ('public', 'shared', 'default')` (`:912`). |

### 2.2 `Phase` Gap (No Project Liveness Check)

| Layer | Location | Current Gap |
|---|---|---|
| In-memory mapper (`mapResource('phase')`) | `backend/src/services/AuthorizationRepository.ts:175-182` | Sets `inheritedVisibility: (row.project_visibility as AuthorizationResource['visibility']) ?? 'private'` (`:179`) **without checking `row.project_status === 'active'`**. |
| SQL point fetch (`findResource('phase')`) | `backend/src/services/AuthorizationRepository.ts:296-303` | Selects `ph.id, ph.restricted_access, p.owner_principal_id AS project_owner_principal_id, p.visibility AS project_visibility FROM phases ph JOIN projects p ON p.id = ph.project_id` (`:297-300`) — **omits `p.status AS project_status`**. |
| SQL `sqlResource('phase')` | `backend/src/services/AuthorizationRepository.ts:417-425` | Uses `from: 'phases ph JOIN projects p ON p.id = ph.project_id'` (`:419`) and sets `inheritedVisibility: 'p.visibility'`, `project: 'ph.project_id'`, `restrictedAccess: 'ph.restricted_access'` (`:421-423`) — **omits `inheritanceAnchor: "p.status = 'active'"`**. |
| Downstream callers & assertions | `backend/src/__tests__/accessMapV2RequirementsLive.test.ts:333`, `backend/src/__tests__/groupOwnerReaderRegister.test.ts:498`, `backend/src/services/PhaseService.ts:219-220, 290-293, 605-621` | `PhaseService` blocks writes on archived Projects (`409 PROJECT_ARCHIVED` at `:219-220`), while `accessMapV2RequirementsLive.test.ts:333` pins that `phase` currently lacks an `inheritanceAnchor`. |

### 2.3 Related Arms Inspected for Consistency

- **`Task` inherited Project grant & Group-owner arms (`AuthorizationService.ts:1388-1429`):** Explicitly gated on `resource.type === 'task' && resource.project && resource.inheritanceAnchor && resource.restrictedAccess` (`:1388-1389`); Phases do **not** participate in the `0e6f09a0` inherited-project-grant arm (`:1387` comment: "Phase shapes acquire no new arm"), though `groupOwnerCondition` still evaluates `owner: 'p.owner_principal_id'` on `phase` (`AuthorizationRepository.ts:421`).
- **`Report` project-access arm (`AuthorizationRepository.ts:183-191, 309-316`, `AuthorizationService.ts:900-908, 1192-1198`):**
  - `mapResource('report')` (`:188`) uses `row.project_status === undefined ? Boolean(reportProjectId) : row.project_status !== null` (explicitly tested to keep `inheritedVisibility` on `archived` Projects in `backend/src/__tests__/reportsProjectAccess.test.ts:149-156`, while `161-163` fails closed on `project_status: null`).
  - `visibilityArms` for `report` (`AuthorizationService.ts:904`) checks `rpt_vis_proj.visibility IN ('public', 'shared', 'default')` without `rpt_vis_proj.status = 'active'`, while task-evidence linkage (`AuthorizationService.ts:1198`) uses `inheritanceAnchor: "rpt_t.project_id IS NOT NULL AND rpt_t_p.status = 'active'"`.

---

## 3. Target Alignment (When Ratified)

1. **`AuthorizationRepository.ts` (`phase` parity with `task`):**
   - `findResource('phase')` (`:296-303`): add `p.status AS project_status` to the `SELECT` list.
   - `mapResource('phase', row)` (`:175-182`): compute `const inheritedProjectLive = row.project_status === undefined || row.project_status === 'active';` (or strictly `row.project_status === 'active'` once every caller supplying `project_visibility` also supplies `project_status`), returning `inheritedVisibility: inheritedProjectLive ? ((row.project_visibility as AuthorizationResource['visibility']) ?? 'private') : null`.
   - `sqlResource('phase')` (`:417-425`): add `inheritanceAnchor: "p.status = 'active'"` alongside `inheritedVisibility: 'p.visibility'` (`:421`).
2. **`AuthorizationService.ts` (`visibilityArms` at `:909-913`):**
   - No change required in `visibilityArms` itself: once `sqlResource('phase')` sets `inheritanceAnchor: "p.status = 'active'"`, `visibilityArms` (`:911-912`) automatically emits `((p.status = 'active') AND NOT (ph.restricted_access) AND p.visibility IN ('public', 'shared', 'default'))`.
3. **Non-regression invariants:**
   - Direct `phase` grants (`grants` on `resource_type = 'phase'`), `admin`/`root` standing, and Project owner access (`p.owner_principal_id`) remain untouched when `p.status = 'archived'`.
   - `PhaseService.listByProject` (`:285+`) and `GET /projects/:id/phases` conceal phases of non-readable archived Projects identically to missing Phases (`404`).

---

## 4. Open Questions for Owner `E110` Sitting

1. **Archived Project Phases — strict liveness vs read-retention:**
   - **Option A (strict parity with Tasks — recommended):** Require `p.status = 'active'` for `phase` inherited visibility (`mapResource('phase')` + `sqlResource('phase')` `inheritanceAnchor`). When a `shared` / `public` / `default` Project is archived, non-owner/ungranted callers lose passive inherited read access to both its Tasks and its Phases simultaneously (unless holding an explicit `phase` grant).
   - **Option B (archived retention):** Retain inherited Phase reads when `p.status = 'archived'` (`p.status IN ('active', 'archived')`) to match `reportsProjectAccess` (`:188`), gating out only non-ratified future statuses.
2. **Strict `row.project_status === 'active'` on synthetic unit fixtures:** Verify whether any existing fast unit tests construct raw `{ id, project_visibility: 'shared', restricted_access: false }` rows for `mapResource('phase', row)` without `project_status`, and update those fixtures cleanly vs falling back when `project_status === undefined` (note `mapResource('task')` at `:130` intentionally requires `row.project_status === 'active'` with no `undefined` bypass!).
3. **`Reports` (`report` visibility arm at `AuthorizationService.ts:904` & `AuthorizationRepository.ts:188`) scope:** Confirm whether `E110` fixes `phase` alone (`9f9df4e0`) while preserving `reportsProjectAccess` (`149-156`) for archived Project Reports, or whether a follow-up sitting reconciles `report` liveness too.
4. **Access Map simulation impact (`accessMapV2RequirementsLive.test.ts:333`):** Adding `inheritanceAnchor: "p.status = 'active'"` to `sqlResource('phase')` must be verified against `AccessMap` requirement counting (`accessMapV2RequirementsLive.test.ts`) and `groupOwnerReaderRegister.test.ts:498`.
