# PO22 Item Plan (4A) — open issues, found 2026-11-30 (owner live test, CMP003, Combizell / MHEC)

Status: NOTES ONLY. Nothing below is fixed yet. Owner will fix all of it together after the root causes are collected.

## Already shipped (context)
- Day table in Google-sheet order; sheet-style Max/Min Days (`prorata_max_days` / `prorata_min_days`), engine's own days kept as "Engine Max/Min Days" (`d577b85`).
- Typing Quantity to Dispatch recalculates the table at once, negatives allowed, no engine call (`e6ea4ef`).
- The Quantity to Dispatch cell is the day's whole lot (engine or own): typing replaces it, empty/0 removes it (`02c91ea`).
- Sheet reference: "[SURFACE] REPORTS_ALL" PLANNING tab. Sheet G cells = auto-lot formula, overwritten by typed numbers on the dates the planner chose; Q = 1 means "opening resets to book opening" (CC correction).

## Root causes found (owner screenshots, 2026-11-30)
1. **Day-by-day table is whole-family only.** Rows are `view.grid` (family totals). Exclusive / each Group / pool status lives only in the hidden "Waterfall" panel. Owner picked Combizell (Exclusive + Group MHEC + Group MHEC_PLC) and saw none of the levels. (Verified in code.)
2. **Two yardsticks on one screen.** Table Max/Min Days = whole-family stock ÷ that day's pro-rata (e.g. 29/12: 72,294.9 ÷ 1,784.2 ≈ 40 d). The yellow banner "MHEC will be short about 7,266 KG from 2026-11-30" = a level's reserve could not be topped up to its Max from the pool (`shortfall = wanted − given`, `mtsWaterfall.js` + planner). Not a stock-out; family can have 49 d while a group is "short". Screen explains neither. (Verified in code.)
3. **30/11 "short" is probably the opening fill.** 30/11 is the CC date; likely the initial "Opening reserve to Max", so "short" means under Max, not out of stock. (UNVERIFIED — needs the Waterfall panel's flow rows; owner to send a screenshot.)
4. **Banner action vs in-transit CSN.** "Order TS U2121 (25,000) by 2026-11-08; it lands 2027-01-20" is a NEW engine order (PO-by already passed, "PO is late"). CSN 3000000239 (PO ASCP2627-0133/1, TRN, lands 29/12) is a different thing and the banner never names it or says why it does not close the gap. A 30/11 shortage with a fix landing 20/1 does not say what happens in between.
5. Smaller: RM-00125 MECELLOSE FMC 25002 has no Target/Critical days (Material Settings data gap, not a bug). "Max Days" and "Engine Max Days" sit side by side with no explanation (e.g. 38 vs 37).

## Proposed fix (not started)
1. Day table: per-level columns (Exclusive Combizell, Group MHEC, Group MHEC_PLC, pool) with each level's own Min/Max cover.
2. Replace the yellow line with one plain sentence per level: which level, how many KG, from which date, and which CSN or new order closes it.
3. Label the two day columns: "Family stock ÷ pro-rata" vs "Level reserve cover".
4. Still open from the owner's list: Exclusive/Group side by side + pool, multi-company view, vendor names in projection, one-line decision text per CSN, fate of the old family-total Max/Min columns in the Excel family tabs.

## Rules to keep
- No engine / core logic change for the Item Plan view (owner, repeated).
- CSN is changed only in CSN Tracker; the table just re-reads it.

## Update 2026-12-01 — the remaining items are done
- Yellow line: one sentence per short level (what is missing, from when, that it is the reserve below Max not a stock-out, next supply
  by PO / CSN, the engine order and whether its PO-by date has passed). `mtsWaterfall.js` `waterfallLines`.
- Day columns named: "Max Days (stock ÷ pro-rata)", "Min Days (before landing ÷ pro-rata)", "Engine Max / Min Days (looks ahead)".
- Lots table: an engine (projection) lot can be tried with another item or vendor; ETD, port, PO-by and "too early" are worked back
  again from the same plant date (display only; levels and pool keep the engine's lot).
- Saved Item Plan lots no longer enter the downloaded plan Excel (`0d17904`).
- Still data, not code: RM-00125 MECELLOSE has no Target / Critical days (Material Settings).

## Update 2026-12-03 — stock in QA is never silent (owner)
Stock a GRN has put into QA is still NOT counted by the plan (correct), but every tab now lists each open QA lot: QA no., GRN, PO, CSN, material,
quantity still in QA (document qty − decided qty), since when, and the days of cover it adds if it passes (quantity ÷ the family's average
daily use). Stand-alone Excel tabs list it always (before, only when the item ran out), family tabs replace the one-line QA row, the Item Plan
shows an "In QA — not counted" table and an "In QA" Excel sheet. Checked against prod: the sum of the open documents' pending quantities equals
`stock_snapshot` QUALITY_INSPECTION for every material. Loader: `mts_qa_lots.handlers.ts`; pure: `mts_qa_lots.logic.ts`.
