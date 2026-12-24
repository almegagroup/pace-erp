import test from "node:test";
import assert from "node:assert/strict";
import { lotsTableRows } from "./mtsLotsTable.js";

const model = {
  blocks: [
    { label: "Exclusive — A", rows: [{ day: "2026-12-01", closing: 90 }, { day: "2026-12-02", closing: 80 }, { day: "2026-12-03", closing: 150 }] },
    { label: "G", rows: [{ day: "2026-12-01", closing: 190 }, { day: "2026-12-02", closing: 170 }, { day: "2026-12-03", closing: 160 }] },
  ],
  pool: [{ day: "2026-12-01", before: 500, after: 500 }, { day: "2026-12-02", before: 500, after: 500 }, { day: "2026-12-03", before: 500, after: 440 }],
};
const sheetGrid = ["2026-12-01", "2026-12-02", "2026-12-03"].map((day, i) => ({ day, use: 10, prorata_max_days: [9, 8, 15][i], prorata_min_days: [8, 7, 8][i] }));
const plan = {
  prediction: [
    { source: "ENGINE", material: "A", supplier: "V1", date: "2026-12-01", qty: 1000, import_etd: "2026-11-01", port_eta: "2026-11-20" },
    { source: "ENGINE", material: "A", supplier: "V1", date: "2026-12-03", qty: 2000, import_etd: null, port_eta: null },
  ],
  vendor_choices: [{ material_id: "m", port_to_plant_days: 6, options: [{ vendor_id: "v", vendor_label: "Shandong", lead_time_days: 25, booking_time_days: 9, earliest_plant_eta: "2026-12-01", moq_qty: 0, order_multiple_qty: 0 }] }],
  arrivals: [{ material_id: "m", reference: "PO B/2 · CSN 222", qty: 500, status: "Ordered", vendor: "W", eta_plant: "2026-12-02", etd: "2026-11-10", eta_port: "2026-11-25", reschedule_key: "k2" }],
};

test("engine, typed and CSN lots each appear once, sorted by plant date; a typed day replaces the engine lot of that day", () => {
  const rows = lotsTableRows({ plan, materialId: "m", materialLabel: "A", typedLots: { "2026-12-03": 60 }, choices: { "2026-12-03": { source: "NEW", vendorId: "v" } }, sheetGrid, model });
  assert.deepEqual(rows.map((r) => [r.plant_eta, r.source]), [["2026-12-01", "Engine"], ["2026-12-03", "You"]]);
});

test("a typed lot shows ETD / port from the vendor, pro-rata and sheet-style days of its date, and each level's holding before → after", () => {
  const rows = lotsTableRows({ plan, materialId: "m", materialLabel: "A", typedLots: { "2026-12-03": 60 }, choices: { "2026-12-03": { source: "NEW", vendorId: "v" } }, sheetGrid, model });
  const you = rows[1];
  assert.deepEqual([you.import_etd, you.port_eta, you.vendor, you.pro_rata, you.max_days, you.min_days], ["2026-11-08", "2026-11-27", "Shandong", 10, 15, 8]);
  assert.deepEqual(you.levels, [{ label: "Exclusive — A", before: 80, after: 150 }, { label: "G", before: 170, after: 160 }]);
  assert.deepEqual(you.pool, { before: 500, after: 440 });
});

test("an existing CSN brought to a date is its own row: PO / CSN number, its recorded ETD and port", () => {
  const rows = lotsTableRows({ plan, materialId: "m", materialLabel: "A", typedLots: { "2026-12-03": 500 }, choices: { "2026-12-03": { source: "CSN", csnKey: "k2" } }, sheetGrid, model });
  const csn = rows.find((r) => r.source === "CSN");
  assert.deepEqual([csn.po_csn, csn.vendor, csn.import_etd, csn.port_eta, csn.plant_eta, csn.qty], ["PO B/2 · CSN 222", "W", "2026-11-10", "2026-11-25", "2026-12-03", 500]);
});

test("no typed lots: only the engine's lots; no level data: rows still render with empty holdings", () => {
  const rows = lotsTableRows({ plan, materialId: "m", materialLabel: "A", typedLots: {}, choices: {}, sheetGrid, model: { blocks: [], pool: [] } });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].levels, []);
  assert.equal(rows[0].pool, null);
});

test("an engine (projection) lot: pick another item or vendor and its ETD / port / PO-by and flags are worked back again from the same plant date", () => {
  const plan2 = {
    ...plan,
    prediction: [{ source: "ENGINE", material_id: "m", material: "A", supplier: "Shandong", vendor_id: "v", date: "2026-12-03", qty: 2000, import_etd: "2026-11-08", port_eta: "2026-11-27" }],
    vendor_choices: [
      { material_id: "m", material_label: "A", port_to_plant_days: 6, options: [
        { vendor_id: "v", vendor_label: "Shandong", lead_time_days: 25, booking_time_days: 9, earliest_plant_eta: "2026-12-01", moq_qty: 0, order_multiple_qty: 0 },
        { vendor_id: "v2", vendor_label: "Nouryon", lead_time_days: 40, booking_time_days: 5, earliest_plant_eta: "2027-01-10", moq_qty: 0, order_multiple_qty: 0 }] },
      { material_id: "m2", material_label: "B", port_to_plant_days: null, options: [{ vendor_id: "w", vendor_label: "Local", lead_time_days: 7, booking_time_days: 0, earliest_plant_eta: "2026-12-08", moq_qty: 0, order_multiple_qty: 0 }] },
    ],
  };
  const base = lotsTableRows({ plan: plan2, materialId: "m", materialLabel: "A", typedLots: {}, choices: {}, sheetGrid, model, picks: {} })[0];
  assert.deepEqual([base.vendor, base.import_etd, base.po_by, base.too_early, base.pick_material_id, base.pick_vendor_id], ["Shandong", "2026-11-08", "2026-10-30", false, "m", "v"]);
  const slow = lotsTableRows({ plan: plan2, materialId: "m", materialLabel: "A", typedLots: {}, choices: {}, sheetGrid, model, picks: { [base.key]: { materialId: "m", vendorId: "v2" } } })[0];
  assert.deepEqual([slow.vendor, slow.import_etd, slow.port_eta, slow.po_by, slow.too_early], ["Nouryon", "2026-10-24", "2026-11-27", "2026-10-19", true]);
  const other = lotsTableRows({ plan: plan2, materialId: "m", materialLabel: "A", typedLots: {}, choices: {}, sheetGrid, model, picks: { [base.key]: { materialId: "m2", vendorId: "w" } } })[0];
  assert.deepEqual([other.material, other.vendor, other.import_etd, other.port_eta, other.too_early, other.note], ["B", "Local", "2026-11-26", null, true, "no history for port → plant days"]);
  assert.deepEqual(other.material_options.map((o) => o.id), ["m", "m2"]);
  assert.deepEqual(other.vendor_options.map((o) => o.id), ["w"]);
});
