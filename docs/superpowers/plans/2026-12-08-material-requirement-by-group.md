# Material Requirement by Group Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A two-page report (choose, then result) showing RM, PM and INT quantity needed per child group (under mother group) for a period, from the PO21 plan.

**Architecture:** One new pure-logic file (dosage averaging, plan-in-range, requirement roll-up) tested with Deno, two read-only handlers added next to the PO21 handlers (`options` for page 1, `report` for page 2) that reuse PO21's plan helpers, and two frontend pages built on `ErpDenseGrid`, modelled on IN02 (`StockLedgerReportPage.jsx`).

**Tech Stack:** Deno/TypeScript edge handlers on `serviceRoleClient`, React + TanStack Query, `ErpDenseGrid`, `fetchInChunks`.

**Spec:** `docs/superpowers/specs/2026-12-08-material-requirement-by-group-design.md`

## Global Constraints

- Quantities: plan and stroke MT are shown in MT; RM/INT shown in MT; PM in its own base UoM (Unit column). No raw UUIDs anywhere on screen; show `material_code — material_name`.
- Plan source is `erp_planning.customer_plan_line` through PO21's `effectivePlanAt` + `skuDailyDemand` (`mts_requirement.logic.ts`); do not re-implement plan versioning/urgent modes.
- Weighted average dosage = Σ(MT × dosage%) ÷ Σ MT. Requirement = prodshade MT × average dosage ÷ 100.
- Company scope validated on every handler (`resolveCompany` + view-access check, as in `getMtsRequirementReportHandler`); single-company users auto-resolve, multi-company pick from allowed list (`TransactionCompanySelector`).
- New ACL resource `PROC_MTS_MATERIAL_REQ_BY_GROUP`, action VIEW only (bug pattern #6: never share `PROC_MTS_REQUIREMENT`). No hardcoded role arrays (patterns #1/#12).
- Unbounded id arrays use `fetchInChunks` (§8E); no `await` inside row loops (§8B).
- Screen text minimal: short labels, at most one hint line.
- Branch `agent/claude`; any schema/menu data change follows CLAUDE.md §8 and migration-integrity rules (no schema change is expected).

## Review Focus

- Prodshade has no PO21 plan in the period: row shows 0 MT, never errors.
- Prodshade has no approved/current stroke: row is flagged "No stroke", excluded from totals, report still renders.
- Entered stroke MT does not sum to Plan MT: warning only, report uses the entered MT.
- SKU under a Pack BOM with `bom_required = No` (pack codes 599/000/001): no PM rows for it, report flags it.
- Date range crossing months and a one-day range: plan prorated per day, no double counting at month edges.
- Caller's company not in their allowed companies: 403, no data.
- A material used by several child groups appears once as a row with a value in each group's column.

---

## File Structure

- Create `supabase/functions/api/_core/procurement/material_requirement_by_group.logic.ts` — pure functions.
- Create `supabase/functions/api/_core/procurement/material_requirement_by_group.logic.test.ts` — Deno tests.
- Create `supabase/functions/api/_core/procurement/material_requirement_by_group.handlers.ts` — `getMaterialReqOptionsHandler`, `postMaterialReqReportHandler`.
- Modify `supabase/functions/api/_routes/procurement.routes.ts`, `supabase/functions/api/_acl/route-acl-registry.ts`.
- Modify `frontend/src/pages/dashboard/procurement/procurementApi.js` — two client functions.
- Create `frontend/src/pages/dashboard/procurement/planning/MaterialReqByGroupPage.jsx` (page 1) and `MaterialReqByGroupReportPage.jsx` (page 2).
- Modify `frontend/src/navigation/screens/projects/operationModule/operationScreens.js`, `frontend/src/router/AppRouter.jsx`.
- ACL/menu rows: MCP data, dev then prod (Task 5).

### Task 1: Pure logic

**Files:**
- Create: `supabase/functions/api/_core/procurement/material_requirement_by_group.logic.ts`
- Test: `supabase/functions/api/_core/procurement/material_requirement_by_group.logic.test.ts`

**Interfaces:**
- Produces:
  - `type StrokeShare = { strokeId: string; mt: number }`
  - `type DosageLine = { materialId: string; dosagePct: number }`
  - `weightedAverageDosage(shares: StrokeShare[], linesByStroke: Map<string, DosageLine[]>): Map<string, number>` (materialId → average dosage %)
  - `planQtyInRange(dailyByDate: Map<string, number>, from: string, to: string): number` (inclusive ISO dates, sums per-day demand)
  - `rollUpRequirement(input: { rows: GroupRow[] }): RequirementTable` where `GroupRow = { childGroupId: string; prodshadeId: string; mt: number; avgDosage: Map<string, number>; pm: Map<string, number> }` and `RequirementTable = Map<string, Map<string, number>>` (materialId → childGroupId → qty in MT for RM/INT, base UoM for PM).

- [ ] **Step 1: Write failing tests** (names and assertions): `weighted average of 60 MT @20% and 40 MT @30% is 24`; `weighted average with zero total MT returns empty map`; `a material missing from one stroke counts as 0% for that stroke`; `planQtyInRange sums only dates inside the inclusive range`; `rollUpRequirement gives 24 for one prodshade of 100 MT at 24% average`; `rollUpRequirement sums the same material across two prodshades of one child group and keeps other child groups separate`.
- [ ] **Step 2: Run** `deno test supabase/functions/api/_core/procurement/material_requirement_by_group.logic.test.ts`; expected FAIL (module missing).
- [ ] **Step 3: Implement the three functions** above. Round with `roundQty` from `mts_requirement.logic.ts`.
- [ ] **Step 4: Run the same test**; expected all PASS.
- [ ] **Step 5: Commit** `feat(po25): material requirement by group logic`.

### Task 2: Options handler (page 1 data)

**Files:**
- Create: `supabase/functions/api/_core/procurement/material_requirement_by_group.handlers.ts`

**Interfaces:**
- Consumes: Task 1; `resolveCompany`, `requireRequirementViewAccess`, `fail`, `text` and the plan loading used by `getMtsRequirementReportHandler` in `mts_requirement.handlers.ts` (read lines 1278-1420 and the group loading near `mts_customer_plan.handlers.ts:230-255`; export small helpers from there instead of copying if needed).
- Produces: `getMaterialReqOptionsHandler(req, ctx)` for `GET /api/procurement/material-requirement-by-group/options?company_id&from&to` returning `{ mother_groups: {id,name}[], child_groups: {id,name,mother_group_id}[], prodshades: { prodshade_id, prodshade_code, prodshade_name, child_group_id, plan_mt, current_stroke: {id, number} | null, strokes: {id, number}[] }[] }`. Response shape includes no `pagination` key; client must read the bare array/object accordingly (pattern #15).

- [ ] **Step 1: Implement the handler.** Plan MT per prodshade = sum over its SKUs of `planQtyInRange(skuDailyDemand(...))` ÷ 1000; SKU→prodshade mapping and current stroke from `mts_current_stroke` exactly as `mts_requirement.handlers.ts:251-290` does; strokes = APPROVED `stroke_master` rows of that prodshade. Bulk-resolve names, `fetchInChunks` for id lists, no loops with `await`.
- [ ] **Step 2: `deno check` the file**; expected no new errors versus `git stash` baseline.
- [ ] **Step 3: Commit** `feat(po25): options handler`.

### Task 3: Report handler (page 2 data)

**Files:**
- Modify: `supabase/functions/api/_core/procurement/material_requirement_by_group.handlers.ts`

**Interfaces:**
- Consumes: Task 1, Task 2 helpers.
- Produces: `postMaterialReqReportHandler(req, ctx)` for `POST /api/procurement/material-requirement-by-group/report`, body `{ company_id, from, to, rows: { prodshade_id, strokes: { stroke_id, mt }[] }[] }`, returning `{ child_groups: {id,name,mother_group_id,mother_group_name}[], materials: { material_id, material_label, type: "RM"|"INT"|"PM", unit, by_child_group: Record<string, number>, total: number, avg_dosage_by_child_group: Record<string, number> }[], flags: { prodshade_id, reason: "NO_STROKE"|"NO_PLAN"|"PM_NOT_FIXED" }[] }`.

- [ ] **Step 1: Add a handler test** where feasible with pure logic only; handler itself verified in Task 7.
- [ ] **Step 2: Implement.** RM/INT: from `stroke_line` of each selected stroke via `weightedAverageDosage`; `type` from `material_master.material_type`. PM: for each SKU of the prodshade, SKU plan qty × `pack_bom_line` per-unit qty (skip and flag `PM_NOT_FIXED` when the pack code has `bom_required = false`). Reject rows whose prodshade is not in the caller's company (403 `MTS_REQ_SCOPE`).
- [ ] **Step 3: `deno check`**; expected no new errors.
- [ ] **Step 4: Commit** `feat(po25): report handler`.

### Task 4: Routes and route-ACL registry

**Files:**
- Modify: `supabase/functions/api/_routes/procurement.routes.ts` (import + two `case` entries beside line ~885)
- Modify: `supabase/functions/api/_acl/route-acl-registry.ts` (beside line ~408)

- [ ] **Step 1: Add** `"GET:/api/procurement/material-requirement-by-group/options"` and `"POST:/api/procurement/material-requirement-by-group/report"`, both `{ skipAcl: false, resourceCode: "PROC_MTS_MATERIAL_REQ_BY_GROUP", action: "VIEW" }`, and the matching `case` lines.
- [ ] **Step 2: Run** `node scripts/route-acl-registry-guard.mjs`; expected pass.
- [ ] **Step 3: Commit** `feat(po25): routes + ACL registry`.

### Task 5: Screen, menu and ACL data

**Files:**
- Modify: `frontend/src/navigation/screens/projects/operationModule/operationScreens.js` (entry modelled on `PROC_MTS_REQUIREMENT`, line ~434)
- Modify: `frontend/src/router/AppRouter.jsx` (lazy import + route; also the report route)

- [ ] **Step 1:** TX code **PO25** (prod checked 2026-12-08: PO23 = GRN Receiving Report and PO24 = PO Status are taken, PO25 is free), menu group **Procurement** (`GRP_ACL_PROCUREMENT`, beside PO21/PO22); re-check PO25 is free on dev before inserting; route `/dashboard/procurement/material-requirement-by-group`, report route `.../report`.
- [ ] **Step 2: Dev ACL data via MCP** with the CLAUDE.md §8 four-step sequence: menu rows (`erp_menu.menu_master`, `acl.menu_master`, `erp_menu.menu_tree`), capability grant (VIEW): owner ruling 2026-12-08, **everyone** may open this report within their own allowed companies, so grant through `CAP_EVERYONE_REPORTS` (same mechanism as PR24 `PROD_ORDER_INFO_SYSTEM`) and rely on the handlers' company-scope check; also confirm ACL-MASTER (`scripts/acl-master-drift-check.mjs`), new `acl_versions` row per company, `capture_acl_version_source`, `generate_acl_snapshot`, `rebuild_acl_menu_snapshot`. Then `NOTIFY pgrst, 'reload schema'` is not needed (no schema change).
- [ ] **Step 3: Verify** with `precomputed_acl_view` that users of different roles (L1_USER, a Director, ACL-MASTER) all have `PROC_MTS_MATERIAL_REQ_BY_GROUP:VIEW = ALLOW` in their own companies, and that the API returns 403 for a company outside their scope.
- [ ] **Step 4: Commit** the frontend registry/router changes; record the prod ACL step as pending in the final report (prod runs separately).

### Task 6: Frontend pages

**Files:**
- Modify: `frontend/src/pages/dashboard/procurement/procurementApi.js` — `getMaterialReqOptions(params)` and `postMaterialReqReport(body)` using `fetchProcurement`.
- Create: `MaterialReqByGroupPage.jsx`, `MaterialReqByGroupReportPage.jsx` under `frontend/src/pages/dashboard/procurement/planning/`.

**Interfaces:**
- Consumes: Task 2/3 response shapes. Page 1 passes its selection to page 2 through router state (or query keys), never through a re-fetch that could change values.

- [ ] **Step 1: Page 1.** `TransactionCompanySelector`; multi-select Mother group and Child group (state is `[{value,label}]`, map to ids explicitly, pattern #16); period = date range OR month+year; `useQuery` for options (no `useEffect` fetches); `ErpDenseGrid` rows per prodshade with columns Mother group, Child group, Prodshade, Plan MT, Stroke (default current stroke + number; dropdown with other strokes, multi-select; when more than one, an MT input per stroke and a short warning if the sum differs from Plan MT). Button "Generate".
- [ ] **Step 2: Page 2.** `useQuery` on the report; `ErpDenseGrid` with Material, Type, Unit, one column per child group under a mother-group header, Total; column search bar, funnel filters, Excel export via the grid's existing export; flags shown as a single short line.
- [ ] **Step 3: Lint** `npx eslint` on the five touched frontend files; expected no errors. Run `node scripts/jsx-no-undef-guard.mjs`, `node scripts/multivalue-filter-guard.mjs`, `node scripts/frontend-payload-guard.mjs`; expected pass.
- [ ] **Step 4: Commit** `feat(po25): material requirement by group pages`.

### Task 7: Verification against real data

- [ ] **Step 1:** On dev, choose Whites + CTG groups for the current month; confirm every number against a hand calculation: one prodshade's Plan MT × its stroke dosage for White Cement JK equals the report cell; confirm a two-stroke case yields the weighted average (e.g. 60 MT @20% + 40 MT @30% = 24%).
- [ ] **Step 2:** Compare the White Cement JK total for Whites + CTG with the owner's Excel for the same period and report any difference to the owner.
- [ ] **Step 3: Run** `deno test supabase/functions/api/_core/procurement/`, `deno check` on the new files (no new errors vs baseline), `node scripts/hardcoded-role-check-guard.mjs`, `node scripts/stock-posting-guard.mjs`, ESLint. Expected all green.
- [ ] **Step 4:** Click through both pages as a single-company and a multi-company user; confirm 403 for a company outside scope.
- [ ] **Step 5:** Merge flow per CLAUDE.md §0 (`agent/claude` → `dev` → `main`, fast-forward) only when the owner asks; prod ACL data via the same four-step sequence is run separately.
