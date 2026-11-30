import test from "node:test";
import assert from "node:assert/strict";
import { lotLegs, csnOptions } from "./mtsLotLegs.js";

const vendor = { vendor_id: "v1", vendor_label: "Shandong", lead_time_days: 25, booking_time_days: 9, earliest_plant_eta: "2026-12-20", moq_qty: 20000, order_multiple_qty: 5000 };

test("dates are worked back from the plant date: ETD = plant − lead days, port = plant − port→plant days, PO-by = ETD − booking days", () => {
  const out = lotLegs({ plantDate: "2027-01-20", vendorOption: vendor, portToPlantDays: 6, qty: 25000 });
  assert.equal(out.import_etd, "2026-12-26");
  assert.equal(out.port_eta, "2027-01-14");
  assert.equal(out.po_by, "2026-12-17");
  assert.equal(out.note, null);
});

test("no history / no lead time: the date is blank and the note says so, nothing is guessed", () => {
  const noHistory = lotLegs({ plantDate: "2027-01-20", vendorOption: vendor, portToPlantDays: null, qty: 25000 });
  assert.equal(noHistory.port_eta, null);
  assert.match(noHistory.note, /no history/i);
  const noLead = lotLegs({ plantDate: "2027-01-20", vendorOption: { ...vendor, lead_time_days: null }, portToPlantDays: 6, qty: 25000 });
  assert.equal(noLead.import_etd, null);
  assert.equal(noLead.po_by, null);
  assert.match(noLead.note, /no lead time/i);
  const noVendor = lotLegs({ plantDate: "2027-01-20", vendorOption: null, portToPlantDays: 6, qty: 25000 });
  assert.deepEqual([noVendor.import_etd, noVendor.po_by, noVendor.lot_qty], [null, null, 25000]);
});

test("below MOQ is flagged and the real lot is MOQ rounded up to the multiple; a date before the vendor can reach is flagged too", () => {
  const out = lotLegs({ plantDate: "2026-12-10", vendorOption: vendor, portToPlantDays: 6, qty: 12000 });
  assert.equal(out.below_moq, true);
  assert.equal(out.lot_qty, 20000);
  assert.equal(out.too_early, true);
  const fine = lotLegs({ plantDate: "2027-01-20", vendorOption: vendor, portToPlantDays: 6, qty: 22000 });
  assert.deepEqual([fine.below_moq, fine.too_early, fine.lot_qty], [false, false, 25000]);
});

test("existing CSN / PO: only the ones not yet shipped can be chosen; in-transit ones are listed greyed with the reason", () => {
  const arrivals = [
    { material_id: "m", reference: "PO A/1 · CSN 111", qty: 24000, status: "In transit", vendor: "V", eta_plant: "2026-12-29", etd: "2026-11-30", eta_port: "2026-12-22", reschedule_key: null },
    { material_id: "m", reference: "PO B/2 · CSN 222", qty: 25000, status: "Ordered (not shipped)", vendor: "W", eta_plant: "2027-02-10", rescheduled_eta: "2027-02-05", etd: null, eta_port: null, reschedule_key: "k2" },
    { material_id: "other", reference: "PO C", qty: 1, status: "x", reschedule_key: "k3" },
  ];
  const out = csnOptions(arrivals, "m");
  assert.deepEqual(out.map((o) => [o.reference, o.selectable]), [["PO A/1 · CSN 111", false], ["PO B/2 · CSN 222", true]]);
  assert.equal(out[1].eta_plant, "2027-02-05", "the planned date, i.e. the rescheduled one if any");
  assert.match(out[0].reason, /cannot be moved/i);
  assert.equal(out[1].key, "k2");
});
