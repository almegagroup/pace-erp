/*
 * File-Path: frontend/src/pages/dashboard/procurement/planning/MtsItemPlanLotDetail.jsx
 * Domain: PROCUREMENT / MTS PLANNING (PO22 4A Item Plan)
 * Purpose: under the day table, one card per typed Quantity to Dispatch (owner 2026-11-30): the date is the ETA to plant, so say how it
 *          would really come — a NEW order (pick a vendor: lead time, MOQ, flags) or an EXISTING not-yet-shipped CSN / PO (bring it to
 *          this date) — with Import ETD, ETA to Port and PO-by worked back from the plant date. Nothing here edits a CSN.
 * Authority: Frontend (vendor / CSN data from the backend plan; arithmetic in mtsLotLegs.js)
 */
import { useMemo } from "react";
import { csnOptions, lotLegs } from "./mtsLotLegs.js";

const INPUT = "h-7 border border-sky-300 bg-sky-50 px-1.5 text-xs text-sky-900 outline-none focus:border-sky-600";
const q = (value) => (value === null || value === undefined ? "—" : Number(value).toLocaleString("en-IN", { maximumFractionDigits: 3 }));

export default function MtsItemPlanLotDetail({ plan, materialId, typedLots, choices, onChoose, unitLabel }) {
  const choice = (plan?.vendor_choices ?? []).find((c) => c.material_id === materialId) ?? null;
  const csns = useMemo(() => csnOptions(plan?.arrivals, materialId), [plan, materialId]);
  const days = Object.entries(typedLots ?? {}).filter(([, v]) => Number(v) > 0).sort((a, b) => a[0].localeCompare(b[0]));
  if (!days.length) return null;
  return (
    <section className="grid gap-2">
      <h3 className="text-sm font-semibold text-slate-800">Your quantities — how each one would come</h3>
      <div className="grid gap-2 md:grid-cols-2">
        {days.map(([day, qty]) => {
          const pick = choices?.[day] ?? { source: "NEW", vendorId: "", csnKey: "" };
          const vendor = (choice?.options ?? []).find((o) => o.vendor_id === pick.vendorId) ?? null;
          const csn = pick.source === "CSN" ? csns.find((c) => c.key === pick.csnKey) ?? null : null;
          const legs = lotLegs({ plantDate: day, vendorOption: pick.source === "CSN" ? null : vendor, portToPlantDays: choice?.port_to_plant_days ?? null, qty: Number(qty) });
          return (
            <div key={day} className="grid gap-1 border border-slate-300 bg-white p-2 text-xs">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-sm font-semibold text-slate-800">{day} — {q(qty)} {unitLabel}</span>
                <span className="text-slate-500">ETA to Plant</span>
              </div>
              <div className="flex gap-3">
                <label className="flex items-center gap-1"><input type="radio" checked={pick.source !== "CSN"} onChange={() => onChoose(day, { source: "NEW", csnKey: "" })} /> New order</label>
                <label className="flex items-center gap-1"><input type="radio" checked={pick.source === "CSN"} onChange={() => onChoose(day, { source: "CSN" })} /> Existing CSN / PO</label>
              </div>
              {pick.source === "CSN" ? (
                <select value={pick.csnKey} onChange={(event) => onChoose(day, { source: "CSN", csnKey: event.target.value })} className={INPUT}>
                  <option value="">Pick a CSN / PO not yet shipped…</option>
                  {csns.map((c) => (
                    <option key={c.key} value={c.key} disabled={!c.selectable}>
                      {`${c.reference} · ${c.vendor ?? "—"} · ${q(c.qty)} · ETA ${c.eta_plant ?? "—"} · ${c.status}${c.selectable ? "" : ` — ${c.reason}`}`}
                    </option>
                  ))}
                </select>
              ) : (
                <select value={pick.vendorId} onChange={(event) => onChoose(day, { source: "NEW", vendorId: event.target.value })} className={INPUT}>
                  <option value="">Pick a vendor…</option>
                  {(choice?.options ?? []).map((o) => (
                    <option key={o.vendor_id} value={o.vendor_id}>
                      {`${o.vendor_label} · lead ${o.lead_time_days ?? "—"} d · earliest ${o.earliest_plant_eta ?? "—"} · MOQ ${q(o.moq_qty)}${o.unit_total_cost !== null && o.unit_total_cost !== undefined ? ` · ₹${q(o.unit_total_cost)}/unit` : ""}`}
                    </option>
                  ))}
                </select>
              )}
              {csn ? (
                <div className="text-slate-700">
                  {`This CSN / PO is planned for ${csn.eta_plant ?? "—"}; here it would come on ${day}. Recorded ETD ${csn.etd ?? "no data"} · port ${csn.eta_port ?? "no data"}. Change it in CSN Tracker.`}
                </div>
              ) : (
                <table className="w-full border-collapse">
                  <tbody>
                    <tr><td className="pr-2 text-slate-500">Import ETD</td><td className="font-semibold">{legs.import_etd ?? "—"}</td><td className="pr-2 text-slate-500">ETA to Port</td><td className="font-semibold">{legs.port_eta ?? "—"}</td></tr>
                    <tr><td className="pr-2 text-slate-500">PO by</td><td className="font-semibold">{legs.po_by ?? "—"}</td><td className="pr-2 text-slate-500">Real lot</td><td className="font-semibold">{q(legs.lot_qty)} {unitLabel}</td></tr>
                  </tbody>
                </table>
              )}
              {!csn && legs.too_early ? <div className="font-semibold text-rose-700">Too early: this vendor cannot reach {day} if ordered today (earliest {vendor?.earliest_plant_eta}).</div> : null}
              {!csn && legs.below_moq ? <div className="font-semibold text-amber-800">Below this vendor&apos;s MOQ; the real lot is {q(legs.lot_qty)}.</div> : null}
              {!csn && legs.note ? <div className="text-slate-500">{legs.note}</div> : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
