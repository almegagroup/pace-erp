import assert from "node:assert/strict";
import test from "node:test";
import { flowRows, matrixGrid, waterfallLines } from "./mtsWaterfall.js";

const waterfall = {
  events: [
    { day: "2026-10-28", kind: "OPENING_RESERVE", level_kind: "GROUP", level: "Group B", qty: 85797, wanted: 85797, shortfall: 0, pool_before: 108754, pool_after: 22957, by_material: [{ material: "TS", qty: 26000 }], references: [] },
    { day: "2026-11-12", kind: "RECEIPT", level_kind: "POOL", level: "Pool", material: "TS", qty: 25000, wanted: 0, shortfall: 0, pool_before: 0, pool_after: 0, by_material: [], references: ["PO ASC/PO123 · CSN 3000000229"] },
    { day: "2027-03-19", kind: "TOP_UP", level_kind: "GROUP", level: "Group B", qty: 14655, wanted: 43559, shortfall: 28904, pool_before: 14655, pool_after: 0, by_material: [{ material: "Gabrosa", qty: 12294 }], references: [] },
  ],
  matrix: [{
    day: "2026-10-28",
    levels: [{ level: "Exclusive — Gabrosa", by_material: [{ material: "Gabrosa", qty: 6670 }] }, { level: "Group B", by_material: [{ material: "Gabrosa", qty: 100 }, { material: "TS", qty: 900 }] }],
    pool: [{ material: "Gabrosa", qty: 230 }, { material: "TS", qty: 100 }],
    closing: [{ material: "Gabrosa", qty: 7000 }, { material: "TS", qty: 1000 }],
  }],
};

test("flow rows say what happened in words, one row per event day", () => {
  const rows = flowRows(waterfall);
  assert.equal(rows.length, 3);
  assert.match(rows[1].what, /Receipt lands in the pool.*CSN 3000000229/);
  assert.equal(rows[2].short, true);
  assert.match(rows[2].detail, /Gabrosa: 12,294/);
});

test("the Material x Level grid adds up row by row and says so", () => {
  const grid = matrixGrid(waterfall, "2026-10-28");
  assert.deepEqual(grid.levels, ["Exclusive — Gabrosa", "Group B"]);
  assert.equal(grid.rows[0].held, 7000);
  assert.equal(grid.ok, true);
  const broken = matrixGrid({ ...waterfall, matrix: [{ ...waterfall.matrix[0], closing: [{ material: "Gabrosa", qty: 9999 }, { material: "TS", qty: 1000 }] }] });
  assert.equal(broken.ok, false);
});

test("one plain sentence per short level: what is missing, from when, what it means, and what supplies it", () => {
  const lines = waterfallLines(waterfall, [{ material_name: "TS U2121", qty: 25000, po_by: "2027-01-12", eta_plant: "2027-03-18", covers: "Group B" }], "2026-12-01");
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, "Group B");
  assert.equal(lines[0].tone, "warn");
  assert.match(lines[0].text, /Group B reaches its Min on 2027-03-19 and the pool cannot refill it to Max: 28,904 KG missing/);
  assert.match(lines[0].text, /Engine order: TS U2121 25,000 by 2027-01-12, lands 2027-03-18/);
  assert.ok(!/stock-out|runs out/i.test(lines[0].text) || /not a stock-out/i.test(lines[0].text), "it never calls a below-Max reserve a stock-out");
  const fine = waterfallLines({ events: [waterfall.events[0]] });
  assert.deepEqual(fine.map((l) => l.tone), ["ok"]);
});

test("the opening reserve that cannot reach Max is said so ('today', not a stock-out), and the next supply is named from the receipts", () => {
  const w = { events: [
    { day: "2026-12-01", kind: "OPENING_RESERVE", level_kind: "GROUP", level: "G", qty: 100, wanted: 7658, shortfall: 7558, pool_before: 100, pool_after: 0, by_material: [], references: [] },
    { day: "2026-12-29", kind: "RECEIPT", level_kind: "POOL", level: "Pool", material: "TS", qty: 25000, wanted: 0, shortfall: 0, pool_before: 0, pool_after: 0, by_material: [], references: ["PO ASCP2627-0133/1 · CSN 3000000239"] },
  ] };
  const [line] = waterfallLines(w, [{ material_name: "TS U2121", qty: 25000, po_by: "2026-11-15", eta_plant: "2027-01-20", covers: "G" }], "2026-12-01");
  assert.match(line.text, /G cannot be set aside up to its Max today: 7,558 KG missing \(not a stock-out\)/);
  assert.match(line.text, /Next supply: PO ASCP2627-0133\/1 · CSN 3000000239 \(TS 25,000\) lands 2026-12-29/);
  assert.match(line.text, /Engine order: TS U2121 25,000 by 2026-11-15, lands 2027-01-20 — its PO-by date has passed/);
});

test("a short level with nothing to supply it says so", () => {
  const [line] = waterfallLines({ events: [{ day: "2027-03-27", kind: "TOP_UP", level_kind: "OWN", level: "Exclusive — Gabrosa", shortfall: 3335, wanted: 3335 }] }, [], "2026-12-01");
  assert.equal(line.tone, "bad");
  assert.match(line.text, /No receipt or engine order covers it yet/);
});

test("waterfallLines shows the unit and never a raw engine-lot id", () => {
  const w = { events: [
    { day: "2026-12-11", kind: "OPENING_RESERVE", level_kind: "OWN", level: "Exclusive", shortfall: 1666, wanted: 1666 },
    { day: "2026-12-23", kind: "RECEIPT", level_kind: "POOL", level: null, material: "BAG", qty: 3009, references: ["Engine lot d0b6fa2a-e0d2-465f-bbd2-1b0268ff7b89 #1"] },
  ] };
  const [line] = waterfallLines(w, [], "2026-12-11", "NOS");
  assert.match(line.text, /1,666 NOS missing/);
  assert.match(line.text, /Engine lot #1 \(BAG/);
  assert.doesNotMatch(line.text, /d0b6fa2a/);
});
