import test from "node:test";
import assert from "node:assert/strict";
import { levelGridRows, levelGridSpec } from "./mtsLevelGrid.js";

const day = (d) => `2026-12-0${d}`;
const sheetGrid = [1, 2, 3].map((d) => ({
  day: day(d), arrivals: d === 2 ? 700 : 0, planned_lot: d === 3 ? 300 : 0, use: 30,
  events: d === 2 ? [{ kind: "ARRIVAL", member: "A", qty: 700, reference: "PO X/1 · CSN 111", vendor: "Shandong", status: "In transit" }]
    : d === 3 ? [{ kind: "ENGINE", member: "B", qty: 300, vendor: "Nouryon", po_by: "2026-11-15", why: "refill" }] : [],
}));
const mkRows = (reserve) => [1, 2, 3].map((d, i) => ({ day: day(d), opening: reserve[i] + 10, lot: d === 2 ? 40 : 0, use: 10, closing: reserve[i], max_days: 5, min_stock: reserve[i], min_days: 4, min_days_target: 2, max_days_target: 4, min_kg: 20, max_kg: 40, at_min: d === 3 }));
const model = {
  blocks: [{ label: "Exclusive — A", rows: mkRows([90, 130, 120]) }, { label: "G", rows: mkRows([190, 180, 170]) }],
  pool: [1, 2, 3].map((d) => ({ day: day(d), before: 500, after: 500 - (d === 2 ? 40 : 0), landed: d === 2 ? "A 700 — PO X/1 · CSN 111" : "", gave: d === 2 ? "Exclusive — A +40" : "" })),
};

test("one row per day: the family's ETA to Plant, the day's Quantity to Dispatch, every level's own columns, the Pool and the day's PO / CSN lines", () => {
  const rows = levelGridRows({ sheetGrid, model });
  assert.equal(rows.length, 3);
  assert.deepEqual([rows[1].day, rows[1].eta_qty, rows[2].dispatch], [day(2), 700, 300]);
  assert.deepEqual(rows[1].levels.map((l) => [l.label, l.lot, l.closing]), [["Exclusive — A", 40, 130], ["G", 40, 180]]);
  assert.deepEqual([rows[1].pool.before, rows[1].pool.after, rows[1].pool.gave], [500, 460, "Exclusive — A +40"]);
  assert.equal(rows[1].docs[0].reference, "PO X/1 · CSN 111");
});

test("an engine lot is marked as the projection, your lot as yours, an arrival by its status", () => {
  const rows = levelGridRows({ sheetGrid, model });
  assert.deepEqual(rows[1].docs.map((d) => d.tag), ["In transit"]);
  assert.deepEqual(rows[2].docs.map((d) => d.tag), ["Engine lot (projection)"]);
});

test("the column spec: Date, ETA to Plant, Quantity to Dispatch, 12 columns per level, Pool, then PO / CSN, Qty, Supplier, Status", () => {
  const spec = levelGridSpec(["Exclusive — A", "G"], "KG");
  const keys = spec.map((c) => c.key);
  assert.deepEqual(keys.slice(0, 3), ["day", "eta_qty", "dispatch"]);
  assert.equal(keys.filter((k) => k.startsWith("lvl0|")).length, 12);
  assert.equal(keys.filter((k) => k.startsWith("lvl1|")).length, 12);
  assert.ok(["min_days_target", "min_kg", "max_days_target", "max_kg", "at_min"].every((p) => keys.includes(`lvl0|${p}`)), "the level's own Min and Max are their own columns");
  assert.deepEqual(keys.slice(-6), ["pool", "po_csn", "doc_qty", "supplier", "status", "note"]);
  const rows = levelGridRows({ sheetGrid, model });
  const byKey = Object.fromEntries(spec.map((c) => [c.key, c]));
  assert.equal(byKey["lvl0|received"].value(rows[1]), 40);
  assert.deepEqual([byKey["lvl0|min_kg"].value(rows[1]), byKey["lvl0|max_kg"].value(rows[1]), byKey["lvl0|at_min"].value(rows[1]), byKey["lvl0|at_min"].value(rows[2])], [20, 40, "", "AT / BELOW MIN"]);
  assert.equal(byKey.po_csn.value(rows[1]), "PO X/1 · CSN 111");
  assert.equal(byKey.status.value(rows[2]), "Engine lot (projection)");
  assert.equal(byKey.pool.value(rows[1]), "500 → 460");
});

test("no level data (stand-alone or the run failed): the rows still carry the day, ETA and Quantity to Dispatch", () => {
  const rows = levelGridRows({ sheetGrid, model: { blocks: [], pool: [] } });
  assert.deepEqual([rows.length, rows[1].levels.length, rows[1].pool], [3, 0, null]);
});
