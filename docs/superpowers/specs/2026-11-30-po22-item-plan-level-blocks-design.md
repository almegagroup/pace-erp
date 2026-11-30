# PO22 Item Plan — level blocks with instant pool distribution (design)

Date: 2026-11-30. Status: DRAFT for owner approval. Nothing built.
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

## Left to the builder
Exact column order inside a block, how the blocks are arranged on narrow screens, how the parity test seeds its random cases.
