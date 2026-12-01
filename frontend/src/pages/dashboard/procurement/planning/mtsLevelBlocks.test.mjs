import test from "node:test";
import assert from "node:assert/strict";
import { levelBlocks } from "./mtsLevelBlocks.js";

const days = ["2026-12-01", "2026-12-02", "2026-12-03"];
const levelsDaily = {
  levels: [
    { level_kind: "OWN", label: "Exclusive — A", members: ["A"], target_days: 2, max_days: 4, critical_days: 1, days: days.map((day, i) => ({ day, use: 10, reserve: [90, 80, 70][i] })) },
    { level_kind: "GROUP", label: "G", members: ["A", "B"], target_days: 2, max_days: 4, critical_days: 1, days: days.map((day, i) => ({ day, use: 20, reserve: [190, 170, 150][i] })) },
  ],
  pool: days.map((day) => ({ day, qty: 500 })),
};

test("family: one block per level (narrow first) plus the Pool rows, labelled with Min / Max / Critical", () => {
  const out = levelBlocks({ levelsDaily, events: [], typedLots: {}, plannedByDay: {}, materialLabel: "A" });
  assert.deepEqual(out.blocks.map((b) => b.label), ["Exclusive — A", "G"]);
  assert.deepEqual([out.blocks[1].min_days, out.blocks[1].max_days, out.blocks[1].critical_days], [2, 4, 1]);
  assert.equal(out.pool.length, 3);
  assert.equal(out.approximate, false);
});

test("a typed quantity changes the Pool and marks the numbers approximate; the saved lot is not counted twice", () => {
  const out = levelBlocks({ levelsDaily, events: [], typedLots: { "2026-12-02": 300 }, plannedByDay: { "2026-12-02": 100 }, materialLabel: "A" });
  assert.deepEqual(out.pool.map((p) => p.after), [500, 700, 700], "300 typed − 100 already in the plan = +200");
  assert.equal(out.approximate, true);
});

test("an item with no level data renders no blocks", () => {
  assert.deepEqual(levelBlocks({ levelsDaily: null, events: [], typedLots: {}, plannedByDay: {}, materialLabel: null }).blocks, []);
  assert.deepEqual(levelBlocks({ levelsDaily: { levels: [], pool: [] }, events: [], typedLots: {}, plannedByDay: {}, materialLabel: null }).blocks, []);
});

test("a CSN brought to another date: its quantity comes off its own date's pool and lands on the chosen one", () => {
  const out = levelBlocks({ levelsDaily, events: [], typedLots: { "2026-12-03": 200 }, plannedByDay: {}, materialLabel: "A", extraLots: [{ day: "2026-12-02", qty: -200 }] });
  assert.deepEqual(out.pool.map((p) => p.after), [500, 300, 500]);
});

test("a family with one level only still renders that block and the Pool", () => {
  const one = { levels: [levelsDaily.levels[0]], pool: levelsDaily.pool };
  const out = levelBlocks({ levelsDaily: one, events: [], typedLots: {}, plannedByDay: {}, materialLabel: "A" });
  assert.deepEqual(out.blocks.map((b) => b.label), ["Exclusive — A"]);
  assert.equal(out.pool.length, 3);
});

test("the Pool rows say what landed that day (PO / CSN, engine lot, your lot) and which level it was given to", () => {
  const events = [
    { day: "2026-12-02", kind: "RECEIPT", level: "Pool", material: "A", qty: 700, references: ["PO X/1 · CSN 111"] },
    { day: "2026-12-03", kind: "RECEIPT", level: "Pool", material: "B", qty: 900, references: ["Engine lot (2026-12-03)"] },
  ];
  const out = levelBlocks({ levelsDaily, events, typedLots: { "2026-12-03": 300 }, plannedByDay: {}, materialLabel: "A", extraLots: [] });
  assert.deepEqual(out.pool.map((p) => p.landed), ["", "A 700 — PO X/1 · CSN 111", "B 900 — Engine lot (2026-12-03) · Your lot A 300"]);
  assert.deepEqual(out.pool.map((p) => p.gave), ["", "", ""], "no level was topped up in this fixture");
});

test("each level row carries the level's own Min and Max in days and KG (days × its coming daily use) and an at-or-below-Min flag", () => {
  const ld = { levels: [{ level_kind: "OWN", label: "Exclusive — A", members: ["A"], target_days: 2, max_days: 4, critical_days: 1, days: days.map((day, i) => ({ day, use: 10, reserve: [90, 15, 5][i] })) }], pool: levelsDaily.pool };
  const out = levelBlocks({ levelsDaily: ld, events: [], typedLots: {}, plannedByDay: {}, materialLabel: "A" });
  const rows = out.blocks[0].rows;
  assert.deepEqual([rows[0].min_kg, rows[0].max_kg, rows[0].min_days_target, rows[0].max_days_target], [20, 30, 2, 4]);
  assert.deepEqual([rows[0].at_min, rows[1].at_min, rows[2].at_min], [false, true, true], "90 > 20; 15 <= Min 20; 5 <= Min 10 (only one day left in the horizon)");
  assert.equal(rows[2].min_kg, 10, "only the days that exist in the horizon are counted (3 days here, so Max 4 d = 30)");
});

import { openingPoolByMaterial } from "./mtsLevelBlocks.js";

test("a top-up names the lot it came from, and the distribution lists every lot with what each level took", () => {
  const events = [
    { day: "2026-12-01", kind: "OPENING_RESERVE", level: "Exclusive — A", qty: 90, wanted: 90, shortfall: 0, pool_before: 150, by_material: [{ material: "A", qty: 90 }] },
    { day: "2026-12-02", kind: "RECEIPT", level: "Pool", material: "A", qty: 700, references: ["PO X/1 · CSN 111"] },
    { day: "2026-12-03", kind: "TOP_UP", level: "G", qty: 100, wanted: 100, shortfall: 0, pool_before: 760, by_material: [{ material: "A", qty: 100 }] },
  ];
  const out = levelBlocks({ levelsDaily, events, typedLots: {}, plannedByDay: {}, materialLabel: "A", openingByMaterial: { A: 150 } });
  assert.match(out.pool[2].gave, /G \+100 ← .*Stock before the plan \(A\) 60.*PO X\/1 · CSN 111 40/);
  const csn = out.distribution.lots.find((l) => l.label === "PO X/1 · CSN 111");
  assert.deepEqual([csn.qty, csn.drawn, csn.remaining, csn.byLevel], [700, 40, 660, { G: 40 }]);
});

test("the stock before the plan per material is what the first snapshot's pool holds plus what the opening reserve took", () => {
  const waterfall = {
    matrix: [{ day: "2026-12-01", pool: [{ material: "A", qty: 60 }], levels: [] }],
    events: [{ day: "2026-12-01", kind: "OPENING_RESERVE", by_material: [{ material: "A", qty: 90 }, { material: "B", qty: 10 }] }],
  };
  assert.deepEqual(openingPoolByMaterial(waterfall), { A: 150, B: 10 });
  assert.deepEqual(openingPoolByMaterial(null), {});
});
