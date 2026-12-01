import test from "node:test";
import assert from "node:assert/strict";
import { distributeLots } from "./mtsLotDistribution.js";

const receipts = [
  { key: "r1", label: "CSN 111", day: "2026-12-10", material: "A", qty: 100 },
  { key: "r2", label: "Your lot", day: "2026-12-20", material: "A", qty: 100 },
];

test("draws use the stock before the plan first, then the earlier lot, then the later one (FEFO)", () => {
  const draws = [
    { day: "2026-12-05", level: "N", material: "A", qty: 30 },
    { day: "2026-12-12", level: "G", material: "A", qty: 90 },
    { day: "2026-12-25", level: "N", material: "A", qty: 120 },
  ];
  const out = distributeLots({ openingByMaterial: { A: 50 }, receipts, draws });
  const row = (key) => out.lots.find((l) => l.key === key);
  assert.deepEqual([row("opening|A").drawn, row("opening|A").remaining], [50, 0], "30 + the first 20 of the 90");
  assert.deepEqual([row("r1").drawn, row("r1").byLevel], [100, { G: 70, N: 30 }], "the rest of the 90 (70) + 30 of the 120");
  assert.deepEqual([row("r2").drawn, row("r2").remaining, row("r2").byLevel], [90, 10, { N: 90 }]);
  assert.equal(out.unattributed, 0);
});

test("a draw cannot use a lot that has not landed yet; what no lot can cover is reported, never invented", () => {
  const out = distributeLots({ openingByMaterial: { A: 0 }, receipts, draws: [{ day: "2026-12-05", level: "N", material: "A", qty: 40 }] });
  assert.equal(out.lots.find((l) => l.key === "r1").drawn, 0);
  assert.equal(out.unattributed, 40);
});

test("a draw with no known material takes the earliest lot of any material; each lot lists the dates it was drawn", () => {
  const out = distributeLots({
    openingByMaterial: {}, receipts: [{ key: "x", label: "CSN 9", day: "2026-12-01", material: "B", qty: 50 }, ...receipts],
    draws: [{ day: "2026-12-15", level: "G", material: null, qty: 60 }],
  });
  assert.equal(out.lots.find((l) => l.key === "x").drawn, 50);
  assert.equal(out.lots.find((l) => l.key === "r1").drawn, 10);
  assert.deepEqual(out.lots.find((l) => l.key === "x").dates, ["2026-12-15"]);
});

test("attributions per day and level say which lot each top-up came from", () => {
  const out = distributeLots({ openingByMaterial: { A: 20 }, receipts, draws: [{ day: "2026-12-12", level: "G", material: "A", qty: 50 }] });
  assert.deepEqual(out.attributions.map((a) => [a.day, a.level, a.label, a.qty]), [["2026-12-12", "G", "Stock before the plan (A)", 20], ["2026-12-12", "G", "CSN 111", 30]]);
});

import { distributionTable } from "./mtsLotDistribution.js";

test("the table has one row per lot with a KG column per level, what is left and the dates it was drawn; the stock before the plan comes first", () => {
  const out = distributeLots({ openingByMaterial: { A: 50 }, receipts, draws: [{ day: "2026-12-12", level: "G", material: "A", qty: 70 }, { day: "2026-12-13", level: "N", material: "A", qty: 40 }] });
  const t = distributionTable(out, ["N", "G"]);
  assert.deepEqual(t.rows.map((r) => [r.lot, r.landed, r.qty, r.levels, r.remaining, r.dates]), [
    ["Stock before the plan (A)", "", 50, [0, 50], 0, "2026-12-12"],
    ["CSN 111", "2026-12-10", 100, [40, 20], 40, "2026-12-12, 2026-12-13"],
    ["Your lot", "2026-12-20", 100, [0, 0], 100, ""],
  ]);
  assert.equal(t.unattributed, 0);
});
