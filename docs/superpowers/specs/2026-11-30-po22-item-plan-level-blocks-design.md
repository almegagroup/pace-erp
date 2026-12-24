# PO22 Item Plan — level blocks with instant pool distribution (design)

Date: 2026-11-30. Status: APPROVED by the owner 2026-11-30 (level blocks, lot detail block, Excel = screen, Lots table, call 5 below). Nothing built yet.
Related: `docs/mts-planning/PO22-WATERFALL-OWNER-METHOD-2026-10-28.md` (§1–5, 8, 12.6),
`docs/mts-planning/PO22-ITEM-PLAN-OPEN-ISSUES-2026-11-30.md`.

## Intent and why
The owner plans by looking at each level the way the Google sheet showed one item: pro-rata, Min/Max, Quantity to
Dispatch, closing, days. In ERP, an item that sits in a family (Exclusive + Groups) is shown today only as one family total,
so the owner cannot see which level is full, which is short, or what the pool holds. The owner wants to type a quantity and
see, then and there, how the pool distributes it across the levels — like trying a garment on. It is a try-on view: the
engine's own calculation is never changed.

## Goals
1. Stand-alone item: one block (as today). Family item: one block per level — Exclusive, each Group, broad last — plus a Pool
   block. Number of blocks follows the number of levels the item really has.
2. Each level block, per day: Opening, ETA / lot landing, Pro-rata (that level's own demand), Closing, Max Days, Min Stock, Min Days,
   and its Min / Max / Critical days. Pool block: pool quantity per day, what entered, what went out, to whom.
3. Typing a Quantity to Dispatch (add / change / remove, negative allowed) updates every block at once, pool included.
4. Distribution follows the owner's waterfall rules, not new rules (see below).
5. A "Check with engine" button (the existing Preview changes) runs the real engine on the same quantities for the exact result.
6. The screen says plainly when a number is the instant approximation.
7. **Excel = the screen (owner 2026-11-30).** The Item Plan Excel button downloads exactly what is on screen at that moment: every
   block with the user's typed quantities, the chosen vendor / CSN / PO, ETD and Port ETA, and the pool. Today it exports the saved
   plan's grid only (`rows: plan?.grid`) so edits are lost. The file says in a header line that it includes unsaved changes, and
   which numbers are the instant approximation.

8. **A Lots table (owner 2026-11-30)** under the day blocks: one row per Quantity to Dispatch — the engine's lots, the user's typed
   lots (saved or not) and the CSNs the user brought forward. Columns: source (Engine / You / CSN), material, vendor, PO / CSN number,
   Import ETD, ETA to Port, ETA to Plant, Qty, Pro-rata on that day, Max / Min Days on that day, then for every level (Exclusive,
   each Group) what it held just before and just after the lot landed, and what the Pool held before and after. It uses the same
   copy-with-headers button and Excel download as the other tables, and it follows the screen like the day table (goal 7).

## Non-goals / anti-goals
- No change to `mts_family_planner.logic.ts` or any engine / core calculation. No change to saved plans, stock or CSN data.
- CSN is never edited here; it is changed in CSN Tracker and re-read.
- Not a second engine. If the instant numbers drift from the engine, the engine wins and the screen must say so.
- Anti-goal: silently showing instant numbers as if they were the engine's.

## Rules the instant view follows (from the waterfall method)
1. Today every level reserves up to its Max days of its own demand, order Exclusive → narrower Group → broader Group; the rest of
   the stock is the Excess Pool (§3).
2. A level consumes its reserve down to Min, then tops up to Max from the pool, narrow first (§4). A short pool serves the broad
   level less.
3. A receipt (confirmed ETA or the user's lot) enters the pool on its date; the pool changes only by receipts and top-ups (§4–5).
4. Members of a group: only member-level totals are shown; the split inside a group follows the saved usage order / FEFO in the
   engine and is NOT recomputed instantly (§8).

## Approaches considered
- A. User puts each quantity straight into a level (no pool). Simple, but not the engine's rule. Rejected by the owner.
- B1. Run the real engine on every edit on the server. Exact, but took ~2 min on CMP003 and blocked the screen. Rejected for the
  live view; kept as the "Check with engine" button.
- B2. Run the real planner file in the browser. Exact and instant if fast enough; unmeasured, build-path risk. Offered; owner
  chose B3.
- **B3 (chosen by the owner, 2026-11-30): a small instant copy of the waterfall rules in the browser + "Check with engine".**
  Approximate in edge cases; mitigated by an automated parity test against the engine and by the visible label.

## How it works
- Server (read-only, no logic change): the Item Plan response additionally carries, per level and per day, the level's own
  demand (pro-rata), plus its Min / Max / Critical days, its members, today's stock by member, the confirmed arrivals by
  member, and the engine's own per-level daily result for the saved plan (the planner already produces `level_days`; only the
  Item Plan does not return it today).
- Browser: a pure module `mtsLevelSim.js` replays the rules above day by day from those inputs plus the user's typed
  quantities, and returns the same per-level / pool rows the engine returns. With no typed change its output must equal the
  engine's saved-plan numbers (this is the first test).
- UI: the day table becomes blocks; Quantity to Dispatch is typed per day; empty/0 removes a lot; the existing sheet-style
  Max/Min Days stay, each computed per block.

## Lot detail block under a typed Quantity to Dispatch (owner 2026-11-30)
Typing a quantity on a date opens a small block under that row. The date is the ETA to plant, so the block says how it would
really come:
1. **Material** (family: member picker). Default = the member the engine would use.
2. **Source, one of:**
   - **New order — pick a vendor.** Each vendor shows lead time (dispatch → plant), earliest plant date if ordered today, MOQ /
     multiple, cost; "too early" if the vendor cannot reach that date, "below MOQ" warning; the real lot after MOQ / multiple.
   - **An existing not-yet-shipped CSN / PO** (status ORDERED, not TRN). Listed with PO number, CSN number, vendor, qty, current
     ETA. Choosing one means "bring this CSN to this date": no new lot is added, the CSN's plant date moves in the try-on view.
     CSNs already in transit (TRN) are listed greyed and cannot be chosen.
3. **Dates worked back from the plant date**, shown at once: Import ETD = plant date − vendor dispatch→plant days; Port ETA = plant
   date − port→plant days (median of received import CSNs); PO-by = ETD − booking days. A chosen CSN shows its own recorded
   ETD / port dates next to the worked-back ones. Where history or a lead time is missing the cell says "no history" / "no lead
   time"; nothing is guessed.
4. Nothing here edits a CSN. The user changes the CSN date in CSN Tracker later; this screen re-reads it. The block only shows the
   effect of "if this CSN came on this date" on every level and the pool.
Data already exists in the Item Plan response (`vendor_choices`: lead time, booking days, MOQ, multiple, cost, port→plant days;
`arrivals` with status / reference / vendor / reschedule key); no engine change.

## Verification
- Parity test (Deno test): for a set of real-shaped and randomised families, compare `mtsLevelSim` output with `planFamily`
  `level_days` (pool, reserve, cover per level per day) with no edits, then with one added and one removed lot. Report the
  mismatches instead of hiding them; a mismatch class we cannot match is written into the doc and on the screen.
- Unit tests for the module, eslint, vite build, all `scripts/*-guard.mjs`.
- The owner clicks through on the deployed app (I have no login).

## Calls I made (owner to check)
1. A quantity typed in a level's block is a lot of one of that level's members (member picker, default = the member the engine
   would use) that lands in the pool on that date and is shown "for <level>". It does not go straight into the level.
2. Inside a group only member totals are shown instantly; the per-member split comes with "Check with engine".
3. The hold-back rule (narrow level keeps its next refill) and refill methods are not copied; they are the main expected source
   of drift and are covered by the label + button.
4. The yellow banner and the "Max Days" naming fix are separate, done after this.
5. Lots table: stock in the Pool is not tied to one lot, so "how much of this lot went to which level" is not a fact the rules
   give. The table therefore shows each level's and the Pool's holding before → after the landing day (a plain, checkable
   number) instead of inventing a per-lot split. Say so if you want a different definition.

## Left to the builder
Exact column order inside a block, how the blocks are arranged on narrow screens, how the parity test seeds its random cases.

## Known drift (measured 2026-11-30, `mts_level_sim_parity.test.ts`)
Instant replay (`mtsLevelSim.js`) vs the real planner, 4 family shapes (MHEC-like Exclusive + 2 nested Groups, single item,
group only, zero demand):
- No edit: equal to the engine (≤ 1 KG) in all 4 shapes.
- One lot added: single item and group-only family equal; MHEC-like family differs on 17 of ~120 days (up to 20,000 KG), on the
  days the engine moves a level's Min date or holds a refill back because of the extra stock. Not copied (design call 3).
- One receipt removed (MHEC-like): equal.
- Rules added after the first parity run: a level waiting below its Min takes the pool the day stock lands; a lot of a material
  serves only the levels that material belongs to; a touched level runs forward on its own demand.

## Amendment 2026-12-01 — one wide table, lot distribution (owner)
Owner's decisions after the first deployed version (replaces the stacked level blocks and the "typing stays in the family table" ruling):
1. One wide table: Date | ETA to Plant qty | Quantity to Dispatch (typed here) | then each level (Exclusive, each Group) as its own column group |
   Pool | PO / CSN | Qty | Supplier | Status | Note. Done in `a5011f2`.
2. Each level's own **Min and Max appear as separate columns** (days and KG: Min days × the level's coming daily use, Max likewise) with a
   "at / below Min" flag — not only in a header. Not done yet.
3. Every **top-up from the pool** is shown on its date in the level's Received / top-up column, with the pool before → after, the
   engine's own dates for the engine's top-ups, and **which lot** it came from ("+40 ← CSN 111"). The source part is not done yet.
4. A separate **Lot distribution table** (option 3 = this plus the "← lot" notes): one row per lot (CSN / PO, engine lot, your lot):
   date landed, qty, what each level took (KG), what the Pool still holds of it, the dates it was drawn. CSN / PO and engine lots use
   the engine's own `allocation_rows` (exact); your typed lots use an instant FEFO attribution in the browser (approximate, labelled).
5. Every edit of Quantity to Dispatch (add, change, remove, negative) recalculates the whole table at once in the browser. It never calls
   the engine, never saves, and never changes the engine's data or calculation; "Preview changes" is the only engine call.
