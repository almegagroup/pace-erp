import test from "node:test";
import assert from "node:assert/strict";
import { simulateLevels } from "./mtsLevelSim.js";

const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];
// Two levels (narrow "N", broad "B"), 10/day each, pool 500 at the start.
const mk = (reserveN, reserveB) => ([
  { label: "N", days: days.map((day, i) => ({ day, use: 10, reserve: reserveN[i] })) },
  { label: "B", days: days.map((day, i) => ({ day, use: 10, reserve: reserveB[i] })) },
]);
const basePool = days.map((day) => ({ day, qty: 500 }));

test("no lots: the replay equals the engine's own numbers", () => {
  const out = simulateLevels({ levels: mk([90, 80, 70, 60], [190, 180, 170, 160]), pool: basePool, events: [], lots: [] });
  assert.deepEqual(out.levels[0].rows.map((r) => r.closing), [90, 80, 70, 60]);
  assert.deepEqual(out.levels[1].rows.map((r) => r.closing), [190, 180, 170, 160]);
  assert.deepEqual(out.pool.map((p) => p.after), [500, 500, 500, 500]);
  assert.equal(out.note, null);
});

test("a lot with no shortage goes to the pool and changes no level", () => {
  const out = simulateLevels({ levels: mk([90, 80, 70, 60], [190, 180, 170, 160]), pool: basePool, events: [], lots: [{ day: "2026-12-02", qty: 300 }] });
  assert.deepEqual(out.pool.map((p) => p.after), [500, 800, 800, 800]);
  assert.deepEqual(out.pool.map((p) => p.before), [500, 500, 800, 800]);
  assert.deepEqual(out.levels[0].rows.map((r) => r.closing), [90, 80, 70, 60]);
});

test("a lot fills a shortage narrow level first, then the broad one, and the pool keeps the rest", () => {
  const events = [
    { day: "2026-12-02", level: "N", kind: "TOP_UP", qty: 0, wanted: 100, shortfall: 100, pool_before: 0 },
    { day: "2026-12-02", level: "B", kind: "TOP_UP", qty: 0, wanted: 200, shortfall: 200, pool_before: 0 },
  ];
  const out = simulateLevels({ levels: mk([90, 80, 70, 60], [190, 180, 170, 160]), pool: basePool.map((p) => ({ ...p, qty: 0 })), events, lots: [{ day: "2026-12-02", qty: 150 }] });
  assert.deepEqual(out.levels[0].rows.map((r) => r.closing), [90, 180, 170, 160], "N is filled by 100 from that day on");
  assert.deepEqual(out.levels[1].rows.map((r) => r.closing), [190, 230, 220, 210], "B gets the remaining 50");
  assert.deepEqual(out.pool.map((p) => p.after), [0, 0, 0, 0]);
  assert.equal(out.levels[0].rows[1].lot, 100, "the day's top-up is shown as that level's lot");
});

test("a negative lot lowers the pool; a top-up that day loses it from the broad level first", () => {
  const events = [
    { day: "2026-12-02", level: "N", kind: "TOP_UP", qty: 40, wanted: 40, shortfall: 0, pool_before: 500 },
    { day: "2026-12-02", level: "B", kind: "TOP_UP", qty: 60, wanted: 60, shortfall: 0, pool_before: 460 },
  ];
  const out = simulateLevels({ levels: mk([90, 130, 120, 110], [190, 240, 230, 220]), pool: basePool.map((p, i) => ({ ...p, qty: i === 0 ? 500 : 400 })), events, lots: [{ day: "2026-12-02", qty: -460 }] });
  // pool 500 → 400 after the top-ups; removing 460 leaves -60: the broad level's 60 is cut first
  assert.equal(out.levels[1].rows[1].closing, 180, "B loses its 60");
  assert.equal(out.levels[0].rows[1].closing, 130, "N keeps its 40");
  assert.deepEqual(out.pool.map((p) => p.after), [500, 0, 0, 0]);
  assert.equal(out.note, null);
});

test("a negative lot bigger than the pool shows 0, never a negative pool, and says so", () => {
  const out = simulateLevels({ levels: mk([90, 80, 70, 60], [190, 180, 170, 160]), pool: basePool, events: [], lots: [{ day: "2026-12-02", qty: -900 }] });
  assert.deepEqual(out.pool.map((p) => p.after), [500, 0, 0, 0]);
  assert.match(out.note, /pool/i);
});

test("zero demand: days are blank, never NaN or Infinity", () => {
  const levels = [{ label: "N", days: days.map((day) => ({ day, use: 0, reserve: 50 })) }];
  const out = simulateLevels({ levels, pool: basePool, events: [], lots: [] });
  assert.ok(out.levels[0].rows.every((r) => r.max_days === null && r.min_days === null));
  assert.ok(out.levels[0].rows.every((r) => Number.isFinite(r.closing) && Number.isFinite(r.opening)));
});

test("sheet-style days: Max = closing ÷ that day's use, Min = (opening − use) ÷ use, whole days", () => {
  const out = simulateLevels({ levels: mk([95, 85, 75, 65], [190, 180, 170, 160]), pool: basePool, events: [], lots: [] });
  const r = out.levels[0].rows[1];
  assert.deepEqual([r.opening, r.use, r.closing, r.max_days, r.min_stock, r.min_days], [95, 10, 85, 8, 85, 8]);
});

test("a level that was waiting below its Min takes a lot up to its Max the day it lands", () => {
  const d6 = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"];
  // 10/day, Min 2 days, Max 4 days; the level sits at 15 (below Min=20) and nothing in the pool, so it is waiting.
  const level = { label: "N", target_days: 2, max_days: 4, days: d6.map((day, i) => ({ day, use: 10, reserve: [15, 5, 0, 0, 0, 0][i] })) };
  const out = simulateLevels({ levels: [level], pool: d6.map((day) => ({ day, qty: 0 })), events: [], lots: [{ day: "2026-12-03", qty: 100 }] });
  assert.equal(out.levels[0].rows[2].lot, 35, "Max (4 days = 40) minus the 5 it holds when the day starts");
  assert.equal(out.levels[0].rows[2].closing, 30, "5 held + 35 received − the day's use of 10");
  assert.equal(out.pool[2].after, 65, "the pool keeps the rest");
});

test("the first-day opening reserve is the level's opening, not a receipt: no negative opening, Min Stock or 0 days", () => {
  const d3 = ["2026-12-01", "2026-12-02", "2026-12-03"];
  const level = { label: "N", target_days: 2, max_days: 4, days: d3.map((day, i) => ({ day, use: 10, reserve: [30, 20, 10][i] })) };
  const events = [{ day: "2026-12-01", level: "N", kind: "OPENING_RESERVE", qty: 40, wanted: 40, shortfall: 0, pool_before: 40 }];
  const out = simulateLevels({ levels: [level], pool: d3.map((day) => ({ day, qty: 0 })), events, lots: [] });
  const first = out.levels[0].rows[0];
  assert.deepEqual([first.lot, first.opening, first.closing, first.min_stock, first.min_days], [0, 40, 30, 30, 3]);
  assert.ok(out.levels[0].rows.every((r) => !Object.is(r.opening, -0) && !Object.is(r.min_stock, -0)));
});

test("every draw from the pool is reported with its day, level, material and KG (the engine's own top-ups split by material, and what comes from the user's lots)", () => {
  const events = [
    { day: "2026-12-02", level: "N", kind: "TOP_UP", qty: 40, wanted: 40, shortfall: 0, pool_before: 500, by_material: [{ material: "A", qty: 30 }, { material: "B", qty: 10 }] },
    { day: "2026-12-03", level: "B", kind: "TOP_UP", qty: 0, wanted: 100, shortfall: 100, pool_before: 0, by_material: [] },
  ];
  const out = simulateLevels({ levels: mk([90, 130, 120, 110], [190, 180, 270, 260]), pool: basePool.map((p, i) => ({ ...p, qty: i === 0 ? 500 : 460 })), events, lots: [{ day: "2026-12-03", qty: 70, material: "A" }] });
  assert.deepEqual(out.draws.filter((d) => d.day === "2026-12-02").map((d) => [d.level, d.material, d.qty]), [["N", "A", 30], ["N", "B", 10]]);
  assert.deepEqual(out.draws.filter((d) => d.day === "2026-12-03").map((d) => [d.level, d.material, d.qty]), [["B", "A", 70]], "the user's 70 KG of A fills part of B's 100 shortfall");
});
