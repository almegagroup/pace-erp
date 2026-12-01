/*
 * PO22 Item Plan Lots table (owner 2026-11-30): one row per Quantity to Dispatch — the engine's lots, the user's typed lots and the
 * existing CSN / PO the user brought to a date — with ETD, ETA to Port, ETA to Plant, qty, pro-rata, Max / Min Days and what every level
 * and the Pool held just before and just after the lot landed. Pure. A lot is not split per level: pool stock is not tied to one lot.
 */
import { csnOptions, lotLegs } from "./mtsLotLegs.js";

export function lotsTableRows({ plan, materialId, materialLabel, typedLots, choices, sheetGrid, model, picks = {} }) {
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

  const labelOf = (c) => c.material_label ?? `${c.material_code ?? ""} ${c.material_name ?? ""}`.trim();
  for (const p of plan?.prediction ?? []) {
    if (p.source !== "ENGINE" || !p.date || typedDays.has(p.date)) continue;
    const key = `E|${p.date}|${p.material}`;
    // Owner 2026-12-01: an engine (projection) lot can be tried with another item or vendor; its ETD / port / PO-by are worked back again
    // from the same plant date. Display only — the levels and the pool keep the engine's own lot.
    const pick = picks[key] ?? { materialId: p.material_id, vendorId: p.vendor_id };
    const pickedChoice = (plan?.vendor_choices ?? []).find((c) => c.material_id === pick.materialId) ?? null;
    const option = (pickedChoice?.options ?? []).find((o) => o.vendor_id === pick.vendorId) ?? null;
    const legs = option ? lotLegs({ plantDate: p.date, vendorOption: option, portToPlantDays: pickedChoice?.port_to_plant_days ?? null, qty: Number(p.qty) }) : null;
    const changed = Boolean(picks[key]);
    rows.push({
      key, source: "Engine", material: changed && pickedChoice ? labelOf(pickedChoice) : p.material, vendor: option?.vendor_label ?? p.supplier ?? null, po_csn: null,
      import_etd: legs ? legs.import_etd : p.import_etd ?? null, port_eta: legs ? legs.port_eta : p.port_eta ?? null, po_by: legs ? legs.po_by : null,
      too_early: legs ? legs.too_early : false, note: legs?.note ?? null, qty: p.qty, ...common(p.date),
      pick_material_id: pick.materialId ?? null, pick_vendor_id: pick.vendorId ?? null,
      material_options: (plan?.vendor_choices ?? []).map((c) => ({ id: c.material_id, label: labelOf(c) })),
      vendor_options: (pickedChoice?.options ?? []).map((o) => ({ id: o.vendor_id, label: o.vendor_label })),
    });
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
