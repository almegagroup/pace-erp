/*
 * PO22 Item Plan (owner 2026-11-30): what a typed Quantity to Dispatch needs to become real — vendor, ETD, port, PO-by, or an
 * existing not-yet-shipped CSN / PO. Pure. Nothing is guessed: a missing lead time or history leaves the date blank and says why.
 */
import { vendorLotQty } from "./mtsItemPlanLots.js";

function addDays(iso, n) {
  const t = Date.parse(`${iso}T00:00:00Z`);
  return new Date(t + n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * @param {{ plantDate: string, vendorOption: any|null, portToPlantDays: number|null, qty: number }} input
 * @returns {{ import_etd: string|null, port_eta: string|null, po_by: string|null, lot_qty: number, too_early: boolean, below_moq: boolean, note: string|null }}
 */
export function lotLegs({ plantDate, vendorOption, portToPlantDays, qty }) {
  const lead = vendorOption && vendorOption.lead_time_days !== null && vendorOption.lead_time_days !== undefined ? Number(vendorOption.lead_time_days) : null;
  const importEtd = lead === null ? null : addDays(plantDate, -lead);
  const portEta = portToPlantDays === null || portToPlantDays === undefined ? null : addDays(plantDate, -Number(portToPlantDays));
  const booking = vendorOption?.booking_time_days === null || vendorOption?.booking_time_days === undefined ? 0 : Number(vendorOption.booking_time_days);
  const notes = [];
  if (vendorOption && lead === null) notes.push("no lead time for this vendor");
  if (portEta === null) notes.push("no history for port → plant days");
  return {
    import_etd: importEtd,
    port_eta: portEta,
    po_by: importEtd === null ? null : addDays(importEtd, -booking),
    lot_qty: vendorOption ? vendorLotQty(qty, vendorOption) : qty,
    too_early: Boolean(vendorOption?.earliest_plant_eta && plantDate < vendorOption.earliest_plant_eta),
    below_moq: Boolean(vendorOption?.moq_qty && qty < vendorOption.moq_qty),
    note: notes.length ? notes.join("; ") : null,
  };
}

/** The member's open CSN / PO pieces for the "use an existing one" choice; only a piece not yet shipped can be brought to another date. */
export function csnOptions(arrivals, materialId) {
  return (arrivals ?? [])
    .filter((a) => a.material_id === materialId)
    .map((a) => ({
      key: a.reschedule_key ?? a.reference,
      reference: a.reference, vendor: a.vendor ?? null, qty: a.qty, status: a.status,
      eta_plant: a.rescheduled_eta ?? a.eta_plant ?? null, etd: a.etd ?? null, eta_port: a.eta_port ?? null,
      selectable: Boolean(a.reschedule_key),
      reason: a.reschedule_key ? null : "In transit or received — cannot be moved",
    }))
    .sort((x, y) => String(x.eta_plant ?? "9999").localeCompare(String(y.eta_plant ?? "9999")));
}
