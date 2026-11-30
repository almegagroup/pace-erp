/*
 * PO22 Item Plan Lots table (owner 2026-11-30): one row per Quantity to Dispatch — the engine's lots, the user's typed lots and the
 * existing CSN / PO the user brought to a date — with ETD, ETA to Port, ETA to Plant, qty, pro-rata, Max / Min Days and what every level
 * and the Pool held just before and just after the lot landed. Pure. A lot is not split per level: pool stock is not tied to one lot.
 */
import { csnOptions, lotLegs } from "./mtsLotLegs.js";

export function lotsTableRows({ plan, materialId, materialLabel, typedLots, choices, sheetGrid, model }) {
  const typedDays = new Set(Object.entries(typedLots ?? {}).filter(([, v]) => Number(v) > 0).map(([d]) => d));
  const gridByDay = new Map((sheetGrid ?? []).map((g) => [g.day, g]));
  const holdingsOn = (day) => {
    const levels = (model?.blocks ?? []).map((block) => {
      const i = block.rows.findIndex((r) => r.day === day);
      if (i < 0) return null;
      return { label: block.label, before: i === 0 ? block.rows[0].opening : block.rows[i - 1].closing, after: block.rows[i].closing };
    }).filter(Boolean);
    const pool = (model?.pool ?? []).find((p) => p.day === day);
    return { levels, pool: pool ? { before: pool.before, after: pool.after } : null };
  };
  const common = (day) => {
    const g = gridByDay.get(day);
    return { plant_eta: day, pro_rata: g?.use ?? null, max_days: g?.prorata_max_days ?? null, min_days: g?.prorata_min_days ?? null, ...holdingsOn(day) };
  };
  const choice = (plan?.vendor_choices ?? []).find((c) => c.material_id === materialId) ?? null;
  const csns = csnOptions(plan?.arrivals, materialId);
  const rows = [];

  for (const p of plan?.prediction ?? []) {
    if (p.source !== "ENGINE" || !p.date || typedDays.has(p.date)) continue;
    rows.push({ key: `E|${p.date}|${p.material}`, source: "Engine", material: p.material, vendor: p.supplier ?? null, po_csn: null, import_etd: p.import_etd ?? null, port_eta: p.port_eta ?? null, qty: p.qty, ...common(p.date) });
  }
  for (const [day, qty] of Object.entries(typedLots ?? {})) {
    if (!(Number(qty) > 0)) continue;
    const pick = choices?.[day] ?? { source: "NEW", vendorId: "", csnKey: "" };
    const csn = pick.source === "CSN" ? csns.find((c) => c.key === pick.csnKey) : null;
    if (csn) {
      rows.push({ key: `C|${day}|${csn.key}`, source: "CSN", material: materialLabel, vendor: csn.vendor, po_csn: csn.reference, import_etd: csn.etd, port_eta: csn.eta_port, qty: Number(qty), ...common(day) });
      continue;
    }
    const vendor = (choice?.options ?? []).find((o) => o.vendor_id === pick.vendorId) ?? null;
    const legs = lotLegs({ plantDate: day, vendorOption: vendor, portToPlantDays: choice?.port_to_plant_days ?? null, qty: Number(qty) });
    rows.push({ key: `Y|${day}`, source: "You", material: materialLabel, vendor: vendor?.vendor_label ?? null, po_csn: null, import_etd: legs.import_etd, port_eta: legs.port_eta, qty: Number(qty), ...common(day) });
  }
  return rows.sort((a, b) => a.plant_eta.localeCompare(b.plant_eta) || a.source.localeCompare(b.source));
}
