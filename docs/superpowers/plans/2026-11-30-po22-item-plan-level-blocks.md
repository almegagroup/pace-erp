# PO22 Item Plan — level blocks, lot detail, Lots table, Excel = screen — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In PO22 4A (Item Plan) show a family item as one block per level plus a Pool block, let the user type lots and see every level and the pool change at once, pick a vendor or an existing unshipped CSN/PO for a lot with ETD / port / plant dates, list all lots in one copyable table, and make Excel equal the screen.

**Architecture:** The server only adds read-only data it already computes (per-level daily records, per-level demand, vendor and CSN options). A pure browser module replays the owner's waterfall rules on that data plus the user's typed lots. "Preview changes" (existing) stays the exact engine check. No engine / core logic file changes.

**Tech Stack:** Deno (supabase edge handlers, `deno test --no-check`), React + TanStack Query, ExcelJS via `downloadColoredExcelFile`, `node:test` for frontend `.mjs` tests, eslint, vite.

**Spec:** `docs/superpowers/specs/2026-11-30-po22-item-plan-level-blocks-design.md` (read it first; rules come from `docs/mts-planning/PO22-WATERFALL-OWNER-METHOD-2026-10-28.md` §3–5, 8, 12.6).

## Global Constraints
- Never edit `mts_family_planner.logic.ts` or any other engine / core calculation file; only read their output.
- Instant numbers must be labelled "approximate"; "Preview changes" is the exact result.
- CSN / PO are never edited from this screen; CSN is changed in CSN Tracker.
- No raw UUID shown anywhere (CLAUDE.md §8A); useQuery for all fetching; company scope unchanged (existing handler checks).
- Days are whole numbers, rounded down; stand-alone item = one block, family = one block per level + Pool.
- New backend fields are additive; existing fields the tab and Excel already use keep their names and meaning.
- Every task ends with eslint clean on touched files and `node --test frontend/src/pages/dashboard/procurement/planning/*.test.mjs` green; backend tasks also `deno test --no-check` on the touched test file. Merge to dev/main only on the owner's "ha koro" (CLAUDE.md §0).

## Review Focus
1. Family with one level only (e.g. Exclusive only, or one Group): blocks still render, Pool block shows the remainder.
2. Item with zero demand months (pro-rata 0): days are blank, never `NaN`/`Infinity`, sim does not divide by zero.
3. User types a negative or 0 on an engine lot day: the lot is removed/reduced, pool never shows a negative that the engine would not produce without a warning.
4. A lot typed on a date before its vendor's earliest plant date, or below MOQ: shown flagged, not silently rounded.
5. CSN already in transit (TRN) is listed greyed and cannot be chosen; a CSN with no ETD / port data shows "no data", not a guessed date.

## File Structure
- Create `supabase/functions/api/_core/procurement/mts_item_plan_levels.logic.ts` — pure builder of the new response fields.
- Modify `supabase/functions/api/_core/procurement/mts_item_plan.handlers.ts` (add the fields), `mts_planning.handlers.ts` (only to expose already-built inputs on `_internal` and request `level_days` for the shown run).
- Create `frontend/src/pages/dashboard/procurement/planning/mtsLevelSim.js` (+ `.test.mjs`) — instant waterfall replay.
- Create `mtsLotLegs.js` (+ `.test.mjs`) — ETD / port / PO-by / MOQ / flags for one lot.
- Create `MtsItemPlanLevelBlocks.jsx`, `MtsItemPlanLotDetail.jsx`, `MtsItemPlanLotsTable.jsx`.
- Modify `MtsItemPlanTab.jsx` (wire blocks, lots table, Excel), `procurementApi.js` only if a response key needs mapping.

---

### Task 1: Server — level data in the Item Plan response
**Files:** Create `mts_item_plan_levels.logic.ts`, test `mts_item_plan_levels.logic.test.ts`; Modify `mts_item_plan.handlers.ts`, `mts_planning.handlers.ts`.
**Interfaces:**
- Produces `buildLevelsDaily(input): { levels: LevelDaily[]; pool: PoolDaily[] }` where `LevelDaily = { label: string; level_kind: "OWN"|"GROUP"; members: string[]; target_days: number|null; max_days: number|null; critical_days: number|null; days: Array<{ day: string; use: number; reserve: number; cover_days: number|null }> }` and `PoolDaily = { day: string; qty: number }`. Inputs are the planner's `level_days`, `level_policies` and the family's own/group demand series; names only, no UUIDs.
- Response gains `levels_daily` (that object) and `lot_sources` (per member: `{ vendors: [...existing vendor_choices options...], csns: Array<{ po_number, csn_number, vendor, qty, eta_plant, etd, eta_port, status, movable }> }`, built from existing `arrivals`/`vendor_choices`).
- [ ] **Step 1:** Write `mts_item_plan_levels.logic.test.ts`: `buildLevelsDaily` on a fixture with one OWN and one GROUP level returns one block per level, `use` equals the series, `pool` sums unreserved stock; a level with zero demand has `use: 0` and `cover_days: null`.
- [ ] **Step 2:** Run `deno test --no-check mts_item_plan_levels.logic.test.ts`; expect FAIL (module missing).
- [ ] **Step 3:** Implement `buildLevelsDaily` in the new file (pure, no imports from handlers).
- [ ] **Step 4:** In `mts_planning.handlers.ts` pass `level_days: true` to the shown-run `planFamily` call and expose `familyInput` on `_internal`; confirm by existing tests that no existing field changes (diff the shown-run result's `rows` with and without the flag in a test).
- [ ] **Step 5:** In `mts_item_plan.handlers.ts` add `levels_daily` and `lot_sources` to the returned object; `deno check` the file (pre-existing Supabase typing noise only).
- [ ] **Step 6:** Run the new test + `mts_item_plan.logic.test.ts` + `mts_family_planner.logic.test.ts`; expect PASS; commit.

### Task 2: Browser — instant waterfall replay (`mtsLevelSim.js`)
**Files:** Create `mtsLevelSim.js`, `mtsLevelSim.test.mjs`.
**Interfaces:**
- Consumes the shapes from Task 1.
- Produces `simulateLevels({ levels, pool, startReserve, lots, arrivals }): { levels: Array<{label; rows: Array<{day; opening; lot; use; closing; max_days; min_stock; min_days}>}>; pool: Array<{day; before; after}>; mismatchNote: string|null }`, `lots` = `{ day, qty, material }[]` (qty may be ≤ 0), rules = spec "Rules the instant view follows".
- [ ] **Step 1:** Tests (assert exact numbers on a 3-level fixture): (a) no lots → output equals the engine fixture rows; (b) a lot lands in pool on its day, `pool.after = pool.before + qty`; (c) a level at Min tops up to Max narrow-first and the pool falls by exactly the top-ups; (d) short pool serves the broad level less; (e) qty 0 or negative removes/reduces and never makes pool negative without `mismatchNote`; (f) zero-use level gives blank days.
- [ ] **Step 2:** Run `node --test mtsLevelSim.test.mjs`; expect FAIL.
- [ ] **Step 3:** Implement `simulateLevels` as a pure day loop.
- [ ] **Step 4:** Run; expect PASS; eslint; commit.

### Task 3: Parity test against the real engine
**Files:** Create `supabase/functions/api/_core/procurement/mts_level_sim_parity.test.ts`.
**Interfaces:** Consumes `simulateLevels` (import the `.js`) and `planFamily` with `level_days: true`.
- [ ] **Step 1:** Write a Deno test that builds ≥5 families (MHEC-like: Exclusive + two nested Groups; single Group; stand-alone; zero-demand months; a late receipt) and, for each, asserts sim reserve / pool per day equals `planFamily` `level_days` with no edits, then after adding one lot and removing one.
- [ ] **Step 2:** Run with `deno test --no-check`; expect the no-edit cases PASS. Where an edited case differs, do not loosen the assertion: record the difference class in `docs/superpowers/specs/2026-11-30-po22-item-plan-level-blocks-design.md` ("Known drift") and make `simulateLevels` return `mismatchNote` for that class.
- [ ] **Step 2b:** Commit with the drift list.

### Task 4: Level blocks on screen
**Files:** Create `MtsItemPlanLevelBlocks.jsx`; Modify `MtsItemPlanTab.jsx` (render blocks when `plan.family.is_family`, keep today's grid for stand-alone).
**Interfaces:** Consumes `plan.levels_daily`, `simulateLevels`, the existing typed-lot state (`typedLots`, `setDispatchQty`). Produces a component `<MtsItemPlanLevelBlocks plan typedLots onTypeLot />`.
- [ ] **Step 1:** Component test (`.test.mjs` on the pure row-builder it exports, `levelBlockRows(plan, typedLots)`): family → N level blocks + Pool; stand-alone → 1; typed lot changes Pool rows.
- [ ] **Step 2:** Run; expect FAIL. **Step 3:** Implement the component (ErpDenseGrid per block, sheet column order, "approximate" label, "Preview changes" unchanged). **Step 4:** Run tests, eslint, `npx vite build`; commit.

### Task 5: Lot detail block (vendor / existing CSN, ETD, port)
**Files:** Create `mtsLotLegs.js`, `mtsLotLegs.test.mjs`, `MtsItemPlanLotDetail.jsx`; Modify `MtsItemPlanTab.jsx`.
**Interfaces:** Produces `lotLegs({ plantDate, vendorOption, portToPlantDays, qty }): { import_etd: string|null; port_eta: string|null; po_by: string|null; lot_qty: number; too_early: boolean; below_moq: boolean; note: string|null }`.
- [ ] **Step 1:** Tests: ETD = plant − lead days; port = plant − port-to-plant days; po_by = ETD − booking days; `portToPlantDays: null` → `port_eta: null`, note "no history"; qty below MOQ → `below_moq` and `lot_qty` = MOQ rounded up to multiple; plant date before earliest → `too_early`.
- [ ] **Step 2:** Run; FAIL. **Step 3:** Implement `lotLegs` and the block: vendor picker (from `lot_sources`) and unshipped-CSN picker (TRN greyed, not selectable); choosing a CSN moves its plant date in the view only (`typedLots` source "CSN"). **Step 4:** Run tests, eslint; commit.

### Task 6: Lots table
**Files:** Create `MtsItemPlanLotsTable.jsx` (+ row-builder test); Modify `MtsItemPlanTab.jsx`.
**Interfaces:** Consumes `simulateLevels` output, `lotLegs`, `plan.prediction`. Row = `{ source; material; vendor; po_csn; import_etd; port_eta; plant_eta; qty; pro_rata; max_days; min_days; levelHolds: Array<{label; before; after}>; pool: {before; after} }`.
- [ ] **Step 1:** Test the row-builder: engine + typed + CSN lots all appear once, sorted by plant date; level holdings are before → after on the landing day. **Step 2:** FAIL. **Step 3:** Implement grid with the existing Copy-with-headers button and Excel. **Step 4:** Run; commit.

### Task 7: Excel = screen
**Files:** Modify `MtsItemPlanTab.jsx` (`exportExcel`).
- [ ] **Step 1:** Test a pure `itemPlanExcelSheets(viewState)` (new export in `MtsItemPlanLotsTable.jsx` or a small `mtsItemPlanExcel.js`) returns one sheet block per level, the Pool block and the Lots table rows, with a header line "includes unsaved changes" when `typedLots` is non-empty and "approximate" for instant numbers.
- [ ] **Step 2:** FAIL. **Step 3:** Switch `exportExcel` from `plan?.grid` to those sheets. **Step 4:** Run; commit.

### Task 8: Verification and hand-off
- [ ] Run all `scripts/*-guard.mjs`, `npx eslint` on touched files, `node --test` for the planning folder, `deno test --no-check` for touched Deno tests, `npx vite build`.
- [ ] Push to `agent/claude`; report to the owner what was verified and what only they can click-test; merge to dev/main only on "ha koro" (fast-forward, three SHAs equal).

## Self-review
Spec coverage: goals 1–8 → Tasks 4, 2, 2/3, 2, 4 (Preview button kept), 4 (label), 7, 6; lot detail block → 5; parity → 3. Names used across tasks: `levels_daily`, `lot_sources`, `simulateLevels`, `lotLegs`, `typedLots` — consistent. No engine file is in any task's Modify list except exposing already-built values in `mts_planning.handlers.ts` (Task 1 step 4, guarded by a no-change test).
