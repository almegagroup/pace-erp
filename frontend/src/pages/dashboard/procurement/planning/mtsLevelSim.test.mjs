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
