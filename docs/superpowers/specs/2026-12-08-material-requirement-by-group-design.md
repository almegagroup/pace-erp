# Material Requirement by Group (RM / PM / INT) — Design

Date: 2026-12-08. Status: DRAFT for business-owner approval.

## Intent and why
A Director asked: "130 MT White Cement is held physically by Stores for CTG/Whites. How many days of
Whites and CTG does that cover?" Today this is answered by hand in Excel. The owner wants an ERP
report that answers this kind of question: for chosen product groups and a period, how much of each
RM, PM and INT is needed, shown per child group under its mother group, so the Director can compare
it against any quantity or stock figure.

The 130 MT hold is NOT a system reservation (Stores hold it physically). It is not stored here.
The report only produces the requirement; days-of-cover is read by comparing.

## Goals
- Two-page report, same feel as IN02 (filter page, then result grid).
- One result table with RM, PM and INT rows; one column per child group, mother-group header above.
- Planned quantity comes from PO21 (the MTS plan). Mother/child groups come from PO21's existing group masters.
- User can pick stroke(s) per prodshade and enter MT per stroke; the report shows average dosage.

## Non-goals
- No storing of Stores' physical hold; no new reservation concept.
- No days-of-cover calculation or stock comparison in v1 (columns can be added later).
- No change to PO21 / PO22 behaviour or to stroke / Pack BOM masters.

## Anti-goals
- A second, different RM/PM calculation that disagrees with PO21/PO22. Reuse PO21's own logic.
- Raw UUIDs, hand-rolled tables, page-local company pickers, hardcoded role arrays.

## Page 1 — Choose
- Company: shared transaction-company pattern (single = read-only, multi = allowed list).
- Mother group (multi-select) and Child group (multi-select).
- Period: either a date range, or month + year (owner's call: both allowed).
- ErpDenseGrid below: one row per SFG (prodshade) in the chosen groups. Columns: Mother group, Child group,
  Prodshade, Plan MT (from PO21 for the period), Stroke (default = current stroke + its number).
  The Stroke cell has a dropdown with that prodshade's other strokes; user may pick several. When
  more than one stroke is picked, MT is asked for each stroke.
- "Generate report" goes to Page 2.

## Page 2 — Report
- ErpDenseGrid: rows = materials (RM, PM, INT, with a Type column); columns = child groups under
  mother-group headers; a Total column.
- RM / INT quantity = for each prodshade, sum over its strokes of (stroke MT x dosage%), i.e. MT x
  weighted-average dosage. Average dosage is shown (owner's request).
- PM quantity = SKU plan quantity x Pack BOM per-unit PM quantity, from PO21's SKU-level plan.
- Search bar over every column, funnel filters, Excel export: all from ErpDenseGrid.
- Screen text stays minimal (project preference): short labels, at most one hint line.

## Constraints
- Plan source: `erp_planning.customer_plan_line` (SKU, plan_month, base_qty). It is monthly.
- Stroke recipes: `stroke_master` / `stroke_line`; Pack BOM: `pack_bom` / `pack_bom_line`;
  groups: PO21's mother/child group masters (company-scoped). PO21's requirement handler already
  joins these; the new handler must reuse its calculation helpers, not copy them.
- Bug-pattern checklist: company scope on every read; ACL resource of its own (check ACL-MASTER P0076,
  route-ACL registry entry, approver chain not needed); MultiValueFilter / multi-select value shape (#16);
  API-client unwrap shape (#15); unbounded id lists use `fetchInChunks` (§8E); no per-row await loops (§8B).
- Pack BOM `bom_required = No` pack codes (599/000/001) have no fixed PM per unit: those SKUs show
  RM/INT only, PM left out (flagged in the report, not guessed).

## Approaches considered
1. Separate two-page report reusing PO21's calculation (CHOSEN by owner, with the exact layout above).
2. Extra section inside PO22 Item Plan: rejected, PO22 is a heavy day-grid and SCM/Director-only.
3. Stores "hold" recorded in the system plus a report: rejected for now, too heavy for this question.

## Decided by the owner
- Two pages like IN02; multi-select mother and child groups; SFG grid with stroke dropdown, multiple
  strokes allowed; MT asked per stroke on Page 1; Page 2 shows average dosage; plan taken from PO21;
  PM from PO21's SKU plan averaged over the period.

## My calls (please check)
- Date range over monthly plans: each month's plan is prorated by days overlapping the range; month+year
  selects whole months.
- Default for a prodshade: current stroke gets the full Plan MT. With several strokes the plan MT is a
  reference and a warning (not a block) shows when entered MT does not add up to it.
- Weighted average dosage = sum(MT x dosage) / sum(MT).
- SKU to prodshade mapping and PM per prodshade follow the same rules PO21 already uses.
- Access (owner, 2026-12-08): everyone can open this report, within their own ACL company scope. New
  resource, VIEW only, granted through the everyone-reports capability; company scope enforced in the handlers.
  TX code and menu group to be allocated by the builder.

## Left to the builder
Exact endpoints, table shape, TX code, menu placement, ACL provisioning (4-step sequence), tests.
